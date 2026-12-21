import { createHash } from "node:crypto";
import type {
  AdminOrderDetailsResponse,
  CancelOrderBody,
  CancelOrderResponse,
  CancelReason,
  CreateOrderBody,
  CreateOrderResponse,
  DevOutboxStatsResponse,
  LatLon,
  OrderDto,
  OrderEventItem,
  OrderHistoryResponse,
  OrderStatus,
} from "@taxi/contracts";
import { pointToH3Cell } from "@taxi/geo";
import { Queue, Worker } from "bullmq";
import type { AppDeps } from "../../deps";
import type { Sql } from "../../platform/db";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import { type AuthUser, type DriversService, findUserById } from "../identity";
import { consumeQuoteInTx } from "../pricing";
import type { RealtimeService } from "../realtime";
import type { TrackingService } from "../tracking";
import { decide, type OrderActor, type OrderCommand } from "./order-machine";
import {
  decodeOrderCursor,
  findActiveOrderForDriver,
  findActiveOrderForPassenger,
  findOrderById,
  insertOrderEvent,
  listOrderEvents,
  listOrdersPage,
  type OrderRow,
  toOrderDto,
  toStateSnapshot,
} from "./orders.repository";
import { insertOutboxEvent, listOutboxForAggregate, OutboxRelay, type OutboxTargets } from "./outbox";

const DEFAULT_SEARCH_TIMEOUT_MS = 5 * 60_000; // 5 минут
const ENDPOINT_CREATE_ORDER = "POST /orders";

type PgError = { code?: string; constraint_name?: string };
const isUniqueViolation = (err: unknown, constraint?: string) => {
  const e = err as PgError;
  if (e?.code !== "23505") return false;
  return constraint ? e.constraint_name === constraint : true;
};

function hashRequestBody(body: CreateOrderBody): Buffer {
  const normalized = JSON.stringify({
    quoteId: body.quoteId,
    pickupEntrance: body.pickupEntrance ?? null,
    pickupComment: body.pickupComment ?? null,
    paymentMethod: body.paymentMethod,
  });
  return createHash("sha256").update(normalized).digest();
}

function parseRedisConnectionOptions(redisUrl: string): { host: string; port: number; db?: number; password?: string } {
  const u = new URL(redisUrl);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) } : {}),
    ...(u.password ? { password: u.password } : {}),
  };
}

/**
 * Императивная оболочка конечного автомата заказов (Фаза 7):
 * - идемпотентное создание по Idempotency-Key в одной SQL-транзакции с погашением quote;
 * - оптимистичная блокировка (WHERE version = $expected) + повтор до 3 попыток при конкурентной записи;
 * - append-only журнал orders.order_events + transactional outbox + ретранслятор OutboxRelay;
 * - отложенный таймер поиска BullMQ `order-timeouts` (jobId = orderId);
 * - строгие политики доступа (BOLA → 404 для посторонних).
 */
export class OrderService {
  readonly outbox: OutboxRelay;
  private timeoutQueue: Queue<{ orderId: string }> | null = null;
  private timeoutWorker: Worker<{ orderId: string }> | null = null;
  private devCommitDelayMs = 0;
  private searchTimeoutMs = DEFAULT_SEARCH_TIMEOUT_MS;
  private onOrderCompletedHooks: Array<(order: OrderDto) => void | Promise<void>> = [];
  private onOrderTransitionHooks: Array<(order: OrderDto, prevStatus: OrderStatus) => void | Promise<void>> = [];
  private beforeStartHook: ((orderId: string, driverId: string, pin?: string) => Promise<void>) | null = null;
  private beforeCompleteHook:
    | ((orderId: string, driverId: string, location?: LatLon, reason?: string | null) => Promise<void>)
    | null = null;

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">,
    private readonly drivers: DriversService,
    realtime: RealtimeService,
    private readonly tracking: TrackingService,
  ) {
    this.outbox = new OutboxRelay(
      {
        sql: deps.sql,
        redis: deps.redis,
        clock: deps.clock,
        log: deps.log,
        instanceId: deps.config.instanceId,
      },
      realtime,
    );
  }

  onOrderCompleted(hook: (order: OrderDto) => void | Promise<void>): void {
    this.onOrderCompletedHooks.push(hook);
  }

  onOrderTransition(hook: (order: OrderDto, prevStatus: OrderStatus) => void | Promise<void>): void {
    this.onOrderTransitionHooks.push(hook);
  }

  setBeforeStartHook(hook: (orderId: string, driverId: string, pin?: string) => Promise<void>): void {
    this.beforeStartHook = hook;
  }

  setBeforeCompleteHook(
    hook: (orderId: string, driverId: string, location?: LatLon, reason?: string | null) => Promise<void>,
  ): void {
    this.beforeCompleteHook = hook;
  }

  setDevCommitDelayMs(ms: number): void {
    this.devCommitDelayMs = Math.max(0, Math.min(10_000, ms));
  }

  setSearchTimeoutMsForTest(ms: number): void {
    this.searchTimeoutMs = Math.max(50, ms);
  }

  startBackgroundWorkers(): void {
    this.outbox.start();
    if (!this.timeoutQueue) {
      const connection = parseRedisConnectionOptions(this.deps.config.redisUrl);
      this.timeoutQueue = new Queue<{ orderId: string }>("order-timeouts", { connection });
      this.timeoutWorker = new Worker<{ orderId: string }>(
        "order-timeouts",
        async (job) => {
          await this.handleSearchTimeout(job.data.orderId);
        },
        { connection, concurrency: 5 },
      );
      this.timeoutWorker.on("failed", (job, err) => {
        this.deps.log.warn({ jobId: job?.id, err: err.message }, "bullmq: ошибка таймера поиска заказа");
      });
    }
  }

  async stop(): Promise<void> {
    this.outbox.stop();
    await this.timeoutWorker?.close().catch(() => undefined);
    await this.timeoutQueue?.close().catch(() => undefined);
    this.timeoutWorker = null;
    this.timeoutQueue = null;
  }

  // --- Создание заказа (Idempotency-Key + атомарное погашение quote + outbox в 1 транзакции) ---

  async createOrder(
    actor: AuthUser,
    body: CreateOrderBody,
    idempotencyKey: string | undefined,
  ): Promise<CreateOrderResponse> {
    if (!idempotencyKey || idempotencyKey.trim().length < 4 || idempotencyKey.length > 128) {
      throw new DomainError("IDEMPOTENCY_KEY_MISSING", "Передайте заголовок Idempotency-Key (UUID)", 400);
    }

    const user = await findUserById(this.deps.sql, actor.id);
    if (user?.status !== "active") {
      throw new DomainError("USER_BLOCKED", "Аккаунт заблокирован", 403);
    }

    const reqHash = hashRequestBody(body);
    const now = this.deps.clock.now();
    const orderId = newId();
    const searchDeadlineAt = new Date(now.getTime() + this.searchTimeoutMs);

    try {
      const created = await this.deps.sql.begin(async (tx): Promise<CreateOrderResponse> => {
        const q = tx as unknown as Sql;

        // 1. Вставляем ключ идемпотентности. Конкурентный дубль дождётся коммита этой транзакции на PK!
        const insertedKey = await q<{ key: string }[]>`
          insert into orders.idempotency_keys (user_id, endpoint, key, request_hash, status, created_at)
          values (${actor.id}::uuid, ${ENDPOINT_CREATE_ORDER}, ${idempotencyKey}, ${reqHash}, 'in_progress', ${now})
          on conflict (user_id, endpoint, key) do nothing
          returning key
        `;

        if (insertedKey.length === 0) {
          const [existing] = await q<
            Array<{ requestHash: Buffer; status: string; responseBody: CreateOrderResponse | null }>
          >`
            select request_hash as "requestHash", status, response_body as "responseBody"
            from orders.idempotency_keys
            where user_id = ${actor.id}::uuid and endpoint = ${ENDPOINT_CREATE_ORDER} and key = ${idempotencyKey}
          `;
          if (existing) {
            if (!existing.requestHash.equals(reqHash)) {
              throw new DomainError(
                "IDEMPOTENCY_KEY_REUSED",
                "Этот Idempotency-Key уже использовался для другого запроса",
                422,
              );
            }
            if (existing.status === "completed" && existing.responseBody) {
              return existing.responseBody;
            }
          }
          throw new DomainError("CONCURRENT_MODIFICATION", "Запрос уже обрабатывается, повторите чуть позже", 409);
        }

        // 2. Атомарно гасим quote (WHERE consumed_at IS NULL)
        const consumed = await consumeQuoteInTx(q, { quoteId: body.quoteId, userId: actor.id, now });
        if (!consumed.ok) {
          if (consumed.code === "QUOTE_NOT_FOUND") {
            throw new DomainError("QUOTE_NOT_FOUND", "Котировка не найдена", 404);
          }
          if (consumed.code === "QUOTE_NOT_ORDERABLE") {
            throw new DomainError("QUOTE_NOT_ORDERABLE", "По приблизительной оценке заказ создать нельзя", 422);
          }
          throw new DomainError("QUOTE_EXPIRED", "Срок действия цены истёк — пересчитайте тариф", 410);
        }

        const qt = consumed.quote;
        if (qt.surgeMultiplier >= 1.5 && !body.surgeConfirmed) {
          throw new DomainError(
            "SURGE_CONFIRMATION_REQUIRED",
            `Требуется явное подтверждение повышенного коэффициента спроса ×${qt.surgeMultiplier.toFixed(1)}`,
            409,
            { surgeMultiplier: qt.surgeMultiplier },
          );
        }
        if (this.devCommitDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.devCommitDelayMs));
        }

        const pickupH3R8 = pointToH3Cell(qt.pickup, 8);

        // 3. Создаём заказ сразу в статусе searching (version = 1)
        await q`
          insert into orders.orders (
            id, passenger_id, service_area_id, vehicle_class, status, version,
            quote_id, tariff_id, price_minor, currency, price_breakdown, surge_multiplier,
            pickup, pickup_snapped, pickup_title, pickup_entrance, pickup_comment, pickup_h3_r8,
            dropoff, dropoff_snapped, dropoff_title,
            route_distance_m, route_duration_s, route_polyline6,
            payment_method, created_at, search_deadline_at
          )
          values (
            ${orderId}::uuid,
            ${actor.id}::uuid,
            ${qt.serviceAreaId}::uuid,
            ${qt.vehicleClass},
            'searching',
            1,
            ${qt.id}::uuid,
            ${qt.tariffId}::uuid,
            ${qt.priceMinor.toString()}::bigint,
            ${qt.currency},
            ${q.json(qt.breakdown as never)},
            ${qt.surgeMultiplier},
            ST_SetSRID(ST_MakePoint(${qt.pickup.lon}, ${qt.pickup.lat}), 4326)::geography,
            ST_SetSRID(ST_MakePoint(${qt.pickupSnapped.lon}, ${qt.pickupSnapped.lat}), 4326)::geography,
            ${qt.pickupTitle},
            ${body.pickupEntrance ?? null},
            ${body.pickupComment ?? null},
            ${pickupH3R8},
            ST_SetSRID(ST_MakePoint(${qt.dropoff.lon}, ${qt.dropoff.lat}), 4326)::geography,
            ST_SetSRID(ST_MakePoint(${qt.dropoffSnapped.lon}, ${qt.dropoffSnapped.lat}), 4326)::geography,
            ${qt.dropoffTitle},
            ${qt.routeDistanceM},
            ${qt.routeDurationS},
            ${qt.routePolyline6},
            ${body.paymentMethod},
            ${now},
            ${searchDeadlineAt}
          )
        `;

        const orderRow = await findOrderById(q, orderId);
        if (!orderRow) throw new Error("Заказ не найден сразу после вставки");
        const orderDto = toOrderDto(orderRow);

        // 4. Append-only журнал событий + Transactional Outbox в этой же транзакции
        await insertOrderEvent(q, {
          orderId,
          version: 1,
          type: "create",
          fromStatus: null,
          toStatus: "searching",
          actorType: "passenger",
          actorId: actor.id,
          payload: { quoteId: qt.id, vehicleClass: qt.vehicleClass, priceMinor: Number(qt.priceMinor) },
          now,
        });

        await insertOutboxEvent(q, {
          aggregateType: "order",
          aggregateId: orderId,
          eventType: "order.status.changed",
          payload: {
            orderId,
            version: 1,
            status: "searching",
            prevStatus: null,
            at: now.toISOString(),
            vehicleClass: qt.vehicleClass,
          },
          targets: {
            users: [{ ns: "passenger", id: actor.id }],
            adminEvent: "admin.order.changed",
            queues: ["dispatch"],
          },
          now,
        });

        const response: CreateOrderResponse = { order: orderDto };

        // 5. Сохраняем готовый ответ в idempotency_keys
        await q`
          update orders.idempotency_keys
          set status = 'completed', response_code = 201, response_body = ${q.json(response as never)}, resource_id = ${orderId}::uuid
          where user_id = ${actor.id}::uuid and endpoint = ${ENDPOINT_CREATE_ORDER} and key = ${idempotencyKey}
        `;

        return response;
      });

      // Ставим отложенный таймер поиска в BullMQ (jobId = orderId → идемпотентно)
      if (this.timeoutQueue) {
        await this.timeoutQueue
          .add(
            "search-timeout",
            { orderId: created.order.id },
            { jobId: created.order.id, delay: this.searchTimeoutMs, removeOnComplete: true },
          )
          .catch(() => undefined);
      }

      // Немедленно пробуждаем outbox (если не на паузе)
      if (!this.outbox.isPaused()) {
        void this.outbox.processBatch(20).catch(() => undefined);
      }

      return created;
    } catch (err) {
      if (err instanceof DomainError) throw err;
      if (isUniqueViolation(err, "orders_one_active_passenger_uidx")) {
        const existing = await findActiveOrderForPassenger(this.deps.sql, actor.id);
        throw new DomainError("ACTIVE_ORDER_EXISTS", "У вас уже есть активный заказ", 409, {
          orderId: existing?.id ?? null,
        });
      }
      if (isUniqueViolation(err)) {
        throw new DomainError("QUOTE_EXPIRED", "По этой котировке заказ уже создан", 409);
      }
      throw err;
    }
  }

  // --- Универсальный переход автомата с оптимистичной блокировкой ---

  private async applyCommand(
    orderId: string,
    cmd: OrderCommand,
    actor: OrderActor,
    opts: { expectedVersion?: number; maxRetries?: number } = {},
  ): Promise<{ order: OrderDto; prevStatus: OrderStatus; prevDriverId: string | null; noOp: boolean }> {
    const maxAttempts = opts.expectedVersion !== undefined ? 1 : (opts.maxRetries ?? 3);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const now = this.deps.clock.now();
      const outcome = await this.deps.sql.begin(async (tx) => {
        const q = tx as unknown as Sql;
        const row = await findOrderById(q, orderId);
        if (!row) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);

        // Защита от BOLA для участников
        if (actor.type === "passenger" && row.passengerId !== actor.id) {
          throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
        }
        if (actor.type === "driver" && row.driverId !== actor.id) {
          throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
        }

        if (opts.expectedVersion !== undefined && row.version !== opts.expectedVersion) {
          throw new DomainError("CONCURRENT_MODIFICATION", "Заказ уже изменился — обновите экран", 409, {
            currentVersion: row.version,
            currentStatus: row.status,
          });
        }

        const decision = decide(toStateSnapshot(row), cmd, actor, now);
        if (decision.noOp) {
          return {
            conflict: false as const,
            noOp: true as const,
            row,
            prevStatus: row.status,
            prevDriverId: row.driverId,
          };
        }

        if (this.devCommitDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.devCommitDelayMs));
        }

        const p = decision.patch;
        const nextDriverId = p.driverId !== undefined ? p.driverId : row.driverId;
        const nextVehicleId = p.vehicleId !== undefined ? p.vehicleId : row.vehicleId;
        const nextDriverSnap = p.driverSnapshot !== undefined ? p.driverSnapshot : row.driverSnapshot;
        const nextVehicleSnap = p.vehicleSnapshot !== undefined ? p.vehicleSnapshot : row.vehicleSnapshot;
        const nextAssignedAt = p.assignedAt !== undefined ? p.assignedAt : row.assignedAt;
        const nextArrivedAt = p.arrivedAt !== undefined ? p.arrivedAt : row.arrivedAt;
        const nextStartedAt = p.startedAt !== undefined ? p.startedAt : row.startedAt;
        const nextCompletedAt = p.completedAt !== undefined ? p.completedAt : row.completedAt;
        const nextCancelledAt = p.cancelledAt !== undefined ? p.cancelledAt : row.cancelledAt;
        const nextCancelledBy = p.cancelledBy !== undefined ? p.cancelledBy : row.cancelledBy;
        const nextCancelReason = p.cancelReason !== undefined ? p.cancelReason : row.cancelReason;
        const nextCancelFee = p.cancelFeeApplicable !== undefined ? p.cancelFeeApplicable : row.cancelFeeApplicable;
        const nextExcluded = p.excludedDriverIds !== undefined ? p.excludedDriverIds : row.excludedDriverIds;

        // Оптимистичная блокировка: WHERE id = $id AND version = $expected
        const updated = await q<{ id: string }[]>`
          update orders.orders
          set
            status = ${decision.nextStatus},
            version = ${decision.nextVersion},
            driver_id = ${nextDriverId ? q`${nextDriverId}::uuid` : q`null`},
            vehicle_id = ${nextVehicleId ? q`${nextVehicleId}::uuid` : q`null`},
            driver_snapshot = ${nextDriverSnap ? q.json(nextDriverSnap as never) : q`null`},
            vehicle_snapshot = ${nextVehicleSnap ? q.json(nextVehicleSnap as never) : q`null`},
            assigned_at = ${nextAssignedAt},
            arrived_at = ${nextArrivedAt},
            started_at = ${nextStartedAt},
            completed_at = ${nextCompletedAt},
            cancelled_at = ${nextCancelledAt},
            cancelled_by = ${nextCancelledBy},
            cancel_reason = ${nextCancelReason},
            cancel_fee_applicable = ${nextCancelFee},
            excluded_driver_ids = ${nextExcluded}::uuid[]
          where id = ${orderId}::uuid and version = ${row.version}
          returning id
        `;

        if (updated.length === 0) {
          return { conflict: true as const };
        }

        await insertOrderEvent(q, {
          orderId,
          version: decision.nextVersion,
          type: decision.eventType,
          fromStatus: row.status,
          toStatus: decision.nextStatus,
          actorType: actor.type,
          actorId: actor.id,
          payload: decision.eventPayload,
          now,
        });

        const notifyUsers: OutboxTargets["users"] = [{ ns: "passenger", id: row.passengerId }];
        const activeDriverTarget = nextDriverId ?? row.driverId;
        if (activeDriverTarget) {
          notifyUsers.push({ ns: "driver", id: activeDriverTarget });
        }

        const queues: string[] = [];
        if (
          decision.nextStatus === "searching" ||
          decision.nextStatus === "cancelled" ||
          decision.nextStatus === "no_drivers_found"
        ) {
          queues.push("dispatch");
        }

        await insertOutboxEvent(q, {
          aggregateType: "order",
          aggregateId: orderId,
          eventType: "order.status.changed",
          payload: {
            orderId,
            version: decision.nextVersion,
            status: decision.nextStatus,
            prevStatus: row.status,
            at: now.toISOString(),
            ...(nextDriverSnap ? { driver: nextDriverSnap } : {}),
            ...(nextVehicleSnap ? { vehicle: nextVehicleSnap } : {}),
            ...(decision.nextStatus === "cancelled"
              ? { cancel: { by: nextCancelledBy, reason: nextCancelReason, feeApplicable: nextCancelFee } }
              : {}),
          },
          targets: {
            users: notifyUsers,
            adminEvent: "admin.order.changed",
            ...(queues.length > 0 ? { queues } : {}),
          },
          now,
        });

        const fresh = await findOrderById(q, orderId);
        if (!fresh) throw new Error("Заказ исчез после обновления");
        return {
          conflict: false as const,
          noOp: false as const,
          row: fresh,
          prevStatus: row.status,
          prevDriverId: row.driverId,
        };
      });

      if (outcome.conflict) {
        if (attempt >= maxAttempts) {
          throw new DomainError("CONCURRENT_MODIFICATION", "Конфликт одновременного обновления заказа", 409);
        }
        continue;
      }

      const dto = toOrderDto(outcome.row);

      // Синхронизируем статус водителя в Redis (вне транзакции — Redis восстанавливается сам)
      if (!outcome.noOp) {
        await this.syncDriverRedisStatus(dto, outcome.prevDriverId);
        if (!this.outbox.isPaused()) {
          void this.outbox.processBatch(20).catch(() => undefined);
        }
        for (const hook of this.onOrderTransitionHooks) {
          await Promise.resolve(hook(dto, outcome.prevStatus)).catch((err) =>
            this.deps.log.warn({ err, orderId: dto.id }, "ошибка обработчика перехода заказа"),
          );
        }
        if (dto.status === "completed") {
          for (const hook of this.onOrderCompletedHooks) {
            await Promise.resolve(hook(dto)).catch((err) =>
              this.deps.log.warn({ err, orderId: dto.id }, "ошибка постобработки завершённого заказа"),
            );
          }
        }
      }

      return { order: dto, prevStatus: outcome.prevStatus, prevDriverId: outcome.prevDriverId, noOp: outcome.noOp };
    }

    throw new DomainError("CONCURRENT_MODIFICATION", "Не удалось обновить заказ из-за конкуренции", 409);
  }

  private async syncDriverRedisStatus(order: OrderDto, prevDriverId: string | null): Promise<void> {
    try {
      if (order.status === "driver_assigned" && order.driverId) {
        await this.tracking.setDriverOrderStatus(order.driverId, "assigned", order.id);
      } else if (order.status === "in_progress" && order.driverId) {
        await this.tracking.setDriverOrderStatus(order.driverId, "on_trip", order.id);
      } else if (order.status === "completed" || order.status === "cancelled" || order.status === "searching") {
        const driverToFree = order.driverId ?? prevDriverId;
        if (driverToFree) {
          await this.tracking.setDriverOrderStatus(driverToFree, "online", null);
        }
      }
    } catch {
      // Redis — оперативный кэш; истина в PostgreSQL
    }
  }

  // --- Публичные сценарии переходов ---

  async assignDriver(
    orderId: string,
    driverId: string,
    actor: OrderActor = { type: "system", id: null },
  ): Promise<OrderDto> {
    const snap = await this.drivers.getDriverSnapshotForOrder(driverId);
    if (!snap) {
      throw new DomainError("DRIVER_NOT_APPROVED", "Водитель не одобрен или не имеет активной машины", 422);
    }

    try {
      const res = await this.applyCommand(
        orderId,
        {
          type: "assign",
          driverId,
          vehicleId: snap.vehicle.id,
          driver: { firstName: snap.firstName },
          vehicle: {
            make: snap.vehicle.make,
            model: snap.vehicle.model,
            color: snap.vehicle.color,
            plateDisplay: snap.vehicle.plateDisplay,
          },
        },
        actor,
      );
      return res.order;
    } catch (err) {
      if (isUniqueViolation(err, "orders_one_active_driver_uidx")) {
        throw new DomainError("DRIVER_BUSY", "У этого водителя уже есть активный заказ", 409);
      }
      throw err;
    }
  }

  async passengerCancel(actor: AuthUser, orderId: string, body: CancelOrderBody): Promise<CancelOrderResponse> {
    const res = await this.applyCommand(
      orderId,
      { type: "cancel", reason: body.reason },
      { type: "passenger", id: actor.id },
      { expectedVersion: body.expectedVersion },
    );
    return { order: res.order, cancelFeeApplicable: res.order.cancelFeeApplicable };
  }

  async driverArrive(
    actor: AuthUser,
    orderId: string,
    input: { location?: LatLon; expectedVersion?: number },
  ): Promise<OrderDto> {
    const res = await this.applyCommand(
      orderId,
      { type: "arrive", location: input.location },
      { type: "driver", id: actor.id },
      { expectedVersion: input.expectedVersion },
    );
    return res.order;
  }

  async driverStart(
    actor: AuthUser,
    orderId: string,
    input: { pin?: string; expectedVersion?: number } = {},
  ): Promise<OrderDto> {
    if (this.beforeStartHook) {
      await this.beforeStartHook(orderId, actor.id, input.pin);
    }
    const res = await this.applyCommand(
      orderId,
      { type: "start" },
      { type: "driver", id: actor.id },
      { expectedVersion: input.expectedVersion },
    );
    return res.order;
  }

  async driverComplete(
    actor: AuthUser,
    orderId: string,
    input: { location?: LatLon; reason?: string | null; expectedVersion?: number },
  ): Promise<OrderDto> {
    if (this.beforeCompleteHook) {
      await this.beforeCompleteHook(orderId, actor.id, input.location, input.reason);
    }
    const res = await this.applyCommand(
      orderId,
      { type: "complete", location: input.location },
      { type: "driver", id: actor.id },
      { expectedVersion: input.expectedVersion },
    );
    return res.order;
  }

  async driverCancel(
    actor: AuthUser,
    orderId: string,
    input: { reason: CancelReason; expectedVersion?: number },
  ): Promise<OrderDto> {
    const res = await this.applyCommand(
      orderId,
      { type: "driver_cancel", reason: input.reason },
      { type: "driver", id: actor.id },
      { expectedVersion: input.expectedVersion },
    );
    return res.order;
  }

  async driverNoShow(actor: AuthUser, orderId: string, expectedVersion?: number): Promise<OrderDto> {
    const res = await this.applyCommand(
      orderId,
      { type: "no_show" },
      { type: "driver", id: actor.id },
      { expectedVersion },
    );
    return res.order;
  }

  async adminCancel(admin: AuthUser, orderId: string, reason: string): Promise<OrderDto> {
    const res = await this.applyCommand(orderId, { type: "admin_cancel", reason }, { type: "admin", id: admin.id });
    return res.order;
  }

  async handleSearchTimeout(orderId: string): Promise<OrderDto | null> {
    try {
      const res = await this.applyCommand(orderId, { type: "search_timeout" }, { type: "system", id: null });
      if (res.noOp) {
        this.deps.log.info({ orderId, status: res.order.status }, "timeout ignored: заказ уже не в searching");
      }
      return res.order;
    } catch {
      return null;
    }
  }

  // --- Чтение (BOLA-safe, keyset-пагинация) ---

  private assertCanRead(actor: AuthUser, row: OrderRow): void {
    const isAdmin = actor.roles.includes("admin");
    if (!isAdmin && row.passengerId !== actor.id && row.driverId !== actor.id) {
      throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
    }
  }

  async getActiveOrderForPassenger(passengerId: string): Promise<OrderDto | null> {
    const row = await findActiveOrderForPassenger(this.deps.sql, passengerId);
    return row ? toOrderDto(row) : null;
  }

  async getActiveOrderForDriver(driverId: string): Promise<OrderDto | null> {
    const row = await findActiveOrderForDriver(this.deps.sql, driverId);
    return row ? toOrderDto(row) : null;
  }

  async getOrderForActor(actor: AuthUser, orderId: string): Promise<OrderDto> {
    const row = await findOrderById(this.deps.sql, orderId);
    if (!row) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
    this.assertCanRead(actor, row);
    return toOrderDto(row);
  }

  async getOrderEventsForActor(actor: AuthUser, orderId: string): Promise<OrderEventItem[]> {
    const row = await findOrderById(this.deps.sql, orderId);
    if (!row) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
    this.assertCanRead(actor, row);
    return listOrderEvents(this.deps.sql, orderId);
  }

  async listOrders(input: {
    passengerId?: string;
    driverId?: string;
    status?: OrderStatus;
    cursor?: string;
    limit: number;
  }): Promise<OrderHistoryResponse> {
    const cursor = decodeOrderCursor(input.cursor);
    if (input.cursor && !cursor) throw new DomainError("VALIDATION_FAILED", "Неверный курсор", 400);
    return listOrdersPage(this.deps.sql, {
      passengerId: input.passengerId,
      driverId: input.driverId,
      status: input.status,
      cursor,
      limit: input.limit,
    });
  }

  async getAdminOrderDetails(orderId: string): Promise<AdminOrderDetailsResponse> {
    const row = await findOrderById(this.deps.sql, orderId);
    if (!row) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
    const [events, outbox] = await Promise.all([
      listOrderEvents(this.deps.sql, orderId),
      listOutboxForAggregate(this.deps.sql, orderId),
    ]);
    return { order: toOrderDto(row), events, outbox };
  }

  async getOrderById(orderId: string): Promise<OrderDto | null> {
    const row = await findOrderById(this.deps.sql, orderId);
    return row ? toOrderDto(row) : null;
  }

  async getOrderRowForDispatch(orderId: string): Promise<OrderRow | null> {
    return findOrderById(this.deps.sql, orderId);
  }

  async getOutboxStats(): Promise<DevOutboxStatsResponse> {
    return this.outbox.getStats();
  }
}
