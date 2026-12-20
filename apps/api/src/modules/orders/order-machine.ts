import type {
  CancelReason,
  DriverSnapshot,
  LatLon,
  OrderActorType,
  OrderStatus,
  VehicleSnapshot,
} from "@taxi/contracts";
import { haversineMeters } from "@taxi/geo";
import { DomainError } from "../../platform/errors";

export const ARRIVE_MAX_DISTANCE_M = 150;
export const FREE_CANCEL_AFTER_ASSIGN_MS = 2 * 60_000; // 2 мин бесплатно после назначения
export const NO_SHOW_MIN_WAIT_MS = 5 * 60_000; // 5 мин ожидания до неявки

export type OrderStateSnapshot = {
  id: string;
  status: OrderStatus;
  version: number;
  passengerId: string;
  driverId: string | null;
  vehicleId: string | null;
  pickup: LatLon;
  assignedAt: Date | null;
  arrivedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  cancelledBy: OrderActorType | null;
  cancelReason: string | null;
  cancelFeeApplicable: boolean;
  excludedDriverIds: string[];
};

export type OrderCommand =
  | { type: "assign"; driverId: string; vehicleId: string; driver: DriverSnapshot; vehicle: VehicleSnapshot }
  | { type: "driver_cancel"; reason: CancelReason }
  | { type: "search_timeout" }
  | { type: "arrive"; location?: LatLon }
  | { type: "start" }
  | { type: "complete"; location?: LatLon }
  | { type: "cancel"; reason: CancelReason }
  | { type: "no_show" }
  | { type: "admin_cancel"; reason: string };

export type OrderActor = {
  type: OrderActorType;
  id: string | null;
};

export type OrderDecision =
  | { noOp: true; reason: string }
  | {
      noOp: false;
      nextStatus: OrderStatus;
      nextVersion: number;
      patch: {
        driverId?: string | null;
        vehicleId?: string | null;
        driverSnapshot?: DriverSnapshot | null;
        vehicleSnapshot?: VehicleSnapshot | null;
        assignedAt?: Date | null;
        arrivedAt?: Date | null;
        startedAt?: Date | null;
        completedAt?: Date | null;
        cancelledAt?: Date | null;
        cancelledBy?: OrderActorType | null;
        cancelReason?: string | null;
        cancelFeeApplicable?: boolean;
        excludedDriverIds?: string[];
      };
      eventType: OrderCommand["type"];
      eventPayload: Record<string, unknown>;
    };

const TERMINAL_STATUSES: ReadonlySet<OrderStatus> = new Set(["completed", "cancelled", "no_drivers_found"]);

/**
 * Функциональное ядро конечного автомата заказа (ADR 0037):
 * ЧИСТАЯ функция без I/O, БД и часов — принимает текущее состояние, команду, актора и `now`,
 * возвращает детерминированное решение `{ nextStatus, patch, eventPayload }` либо `DomainError`.
 */
export function decide(order: OrderStateSnapshot, cmd: OrderCommand, actor: OrderActor, now: Date): OrderDecision {
  // Повторная отмена уже отменённого заказа тем же участником — идемпотентный no-op (200)
  if (
    order.status === "cancelled" &&
    ((cmd.type === "cancel" && actor.type === "passenger" && order.cancelledBy === "passenger") ||
      (cmd.type === "admin_cancel" && actor.type === "admin"))
  ) {
    return { noOp: true, reason: "already_cancelled" };
  }

  // Таймер поиска — лишь подсказка: если заказ уже не в searching, спокойно игнорируем
  if (cmd.type === "search_timeout") {
    if (actor.type !== "system") {
      throw new DomainError("INVALID_STATE_TRANSITION", "Таймаут поиска может вызвать только система", 409);
    }
    if (order.status !== "searching") {
      return { noOp: true, reason: `timeout_ignored_in_${order.status}` };
    }
    return {
      noOp: false,
      nextStatus: "no_drivers_found",
      nextVersion: order.version + 1,
      patch: {},
      eventType: "search_timeout",
      eventPayload: {},
    };
  }

  // Из терминальных состояний выходов нет никогда
  if (TERMINAL_STATUSES.has(order.status)) {
    throw new DomainError(
      "INVALID_STATE_TRANSITION",
      `Заказ уже в финальном статусе «${order.status}» — переход «${cmd.type}» невозможен`,
      409,
    );
  }

  switch (cmd.type) {
    case "assign": {
      if (actor.type !== "system" && actor.type !== "admin") {
        throw new DomainError("INVALID_STATE_TRANSITION", "Назначать водителя может только система или админ", 409);
      }
      if (order.status !== "searching") {
        throw new DomainError("INVALID_STATE_TRANSITION", `Назначение невозможно из статуса «${order.status}»`, 409);
      }
      if (order.excludedDriverIds.includes(cmd.driverId)) {
        throw new DomainError("INVALID_STATE_TRANSITION", "Этот водитель ранее отказался от данного заказа", 409);
      }
      return {
        noOp: false,
        nextStatus: "driver_assigned",
        nextVersion: order.version + 1,
        patch: {
          driverId: cmd.driverId,
          vehicleId: cmd.vehicleId,
          driverSnapshot: cmd.driver,
          vehicleSnapshot: cmd.vehicle,
          assignedAt: now,
        },
        eventType: "assign",
        eventPayload: { driverId: cmd.driverId, vehicleId: cmd.vehicleId },
      };
    }

    case "driver_cancel": {
      if (actor.type !== "driver" || actor.id !== order.driverId) {
        throw new DomainError("INVALID_STATE_TRANSITION", "Отменить назначение может только назначенный водитель", 409);
      }
      if (order.status !== "driver_assigned") {
        throw new DomainError(
          "INVALID_STATE_TRANSITION",
          `Отказ водителя невозможен из статуса «${order.status}»`,
          409,
        );
      }
      const nextExcluded = order.driverId
        ? [...new Set([...order.excludedDriverIds, order.driverId])]
        : order.excludedDriverIds;
      return {
        noOp: false,
        nextStatus: "searching",
        nextVersion: order.version + 1,
        patch: {
          driverId: null,
          vehicleId: null,
          driverSnapshot: null,
          vehicleSnapshot: null,
          assignedAt: null,
          excludedDriverIds: nextExcluded,
        },
        eventType: "driver_cancel",
        eventPayload: { driverId: order.driverId, reason: cmd.reason },
      };
    }

    case "arrive": {
      if (actor.type !== "driver" || actor.id !== order.driverId) {
        throw new DomainError("INVALID_STATE_TRANSITION", "Отметить прибытие может только назначенный водитель", 409);
      }
      if (order.status !== "driver_assigned") {
        throw new DomainError("INVALID_STATE_TRANSITION", `Прибытие невозможно из статуса «${order.status}»`, 409);
      }
      if (cmd.location) {
        const distM = Math.round(haversineMeters(cmd.location, order.pickup));
        if (distM > ARRIVE_MAX_DISTANCE_M) {
          throw new DomainError(
            "TOO_FAR_FROM_PICKUP",
            `Слишком далеко от точки подачи (${distM} м > ${ARRIVE_MAX_DISTANCE_M} м)`,
            422,
            { distanceM: distM },
          );
        }
      }
      return {
        noOp: false,
        nextStatus: "driver_arrived",
        nextVersion: order.version + 1,
        patch: { arrivedAt: now },
        eventType: "arrive",
        eventPayload: cmd.location ? { location: cmd.location } : {},
      };
    }

    case "start": {
      if (actor.type !== "driver" || actor.id !== order.driverId) {
        throw new DomainError("INVALID_STATE_TRANSITION", "Начать поездку может только назначенный водитель", 409);
      }
      if (order.status !== "driver_arrived") {
        throw new DomainError("INVALID_STATE_TRANSITION", `Старт поездки невозможен из статуса «${order.status}»`, 409);
      }
      return {
        noOp: false,
        nextStatus: "in_progress",
        nextVersion: order.version + 1,
        patch: { startedAt: now },
        eventType: "start",
        eventPayload: {},
      };
    }

    case "complete": {
      if (actor.type !== "driver" || actor.id !== order.driverId) {
        throw new DomainError("INVALID_STATE_TRANSITION", "Завершить поездку может только назначенный водитель", 409);
      }
      if (order.status !== "in_progress") {
        throw new DomainError("INVALID_STATE_TRANSITION", `Завершение невозможно из статуса «${order.status}»`, 409);
      }
      return {
        noOp: false,
        nextStatus: "completed",
        nextVersion: order.version + 1,
        patch: { completedAt: now },
        eventType: "complete",
        eventPayload: cmd.location ? { location: cmd.location } : {},
      };
    }

    case "cancel": {
      if (actor.type !== "passenger" || actor.id !== order.passengerId) {
        throw new DomainError("INVALID_STATE_TRANSITION", "Отменить заказ этой командой может только пассажир", 409);
      }
      if (order.status !== "searching" && order.status !== "driver_assigned" && order.status !== "driver_arrived") {
        throw new DomainError(
          "INVALID_STATE_TRANSITION",
          `Пассажир не может отменить заказ в статусе «${order.status}»`,
          409,
        );
      }
      let cancelFeeApplicable = false;
      if (order.status === "driver_arrived") {
        cancelFeeApplicable = true;
      } else if (order.status === "driver_assigned" && order.assignedAt) {
        cancelFeeApplicable = now.getTime() - order.assignedAt.getTime() > FREE_CANCEL_AFTER_ASSIGN_MS;
      }
      return {
        noOp: false,
        nextStatus: "cancelled",
        nextVersion: order.version + 1,
        patch: {
          cancelledAt: now,
          cancelledBy: "passenger",
          cancelReason: cmd.reason,
          cancelFeeApplicable,
        },
        eventType: "cancel",
        eventPayload: { reason: cmd.reason, cancelFeeApplicable },
      };
    }

    case "no_show": {
      if (actor.type !== "driver" || actor.id !== order.driverId) {
        throw new DomainError(
          "INVALID_STATE_TRANSITION",
          "Зафиксировать неявку может только назначенный водитель",
          409,
        );
      }
      if (order.status !== "driver_arrived" || !order.arrivedAt) {
        throw new DomainError("INVALID_STATE_TRANSITION", "Неявка фиксируется только в статусе ожидания на месте", 409);
      }
      const waitedMs = now.getTime() - order.arrivedAt.getTime();
      if (waitedMs < NO_SHOW_MIN_WAIT_MS) {
        throw new DomainError(
          "INVALID_STATE_TRANSITION",
          `Неявку можно зафиксировать после 5 минут ожидания (прошло ${Math.floor(waitedMs / 1000)} с)`,
          409,
          { waitedS: Math.floor(waitedMs / 1000) },
        );
      }
      return {
        noOp: false,
        nextStatus: "cancelled",
        nextVersion: order.version + 1,
        patch: {
          cancelledAt: now,
          cancelledBy: "driver",
          cancelReason: "no_show",
          cancelFeeApplicable: true,
        },
        eventType: "no_show",
        eventPayload: { reason: "no_show", cancelFeeApplicable: true },
      };
    }

    case "admin_cancel": {
      if (actor.type !== "admin" && actor.type !== "system") {
        throw new DomainError("INVALID_STATE_TRANSITION", "Принудительная отмена доступна только админу/системе", 409);
      }
      return {
        noOp: false,
        nextStatus: "cancelled",
        nextVersion: order.version + 1,
        patch: {
          cancelledAt: now,
          cancelledBy: actor.type,
          cancelReason: cmd.reason,
          cancelFeeApplicable: false,
        },
        eventType: "admin_cancel",
        eventPayload: { reason: cmd.reason },
      };
    }
  }
}
