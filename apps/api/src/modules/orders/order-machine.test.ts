import type { OrderActorType, OrderStatus } from "@taxi/contracts";
import { describe, expect, it } from "vitest";
import { decide, type OrderCommand, type OrderStateSnapshot } from "./order-machine";

const PASSENGER = "019ac000-0000-7000-8000-000000000101";
const DRIVER = "019ac000-0000-7000-8000-000000000201";
const VEHICLE = "019ac000-0000-7000-8000-000000000701";
const ADMIN = "019ac000-0000-7000-8000-000000000301";
const BASE_TIME = new Date("2026-12-20T10:00:00.000Z");

function makeOrder(status: OrderStatus, overrides: Partial<OrderStateSnapshot> = {}): OrderStateSnapshot {
  const hasDriver = status === "driver_assigned" || status === "driver_arrived" || status === "in_progress";
  return {
    id: "019ac000-0000-7000-8000-000000009999",
    status,
    version: 1,
    passengerId: PASSENGER,
    driverId: hasDriver ? DRIVER : null,
    vehicleId: hasDriver ? VEHICLE : null,
    pickup: { lat: 41.3111, lon: 69.2797 },
    assignedAt: hasDriver ? BASE_TIME : null,
    arrivedAt: status === "driver_arrived" || status === "in_progress" ? BASE_TIME : null,
    startedAt: status === "in_progress" ? BASE_TIME : null,
    completedAt: status === "completed" ? BASE_TIME : null,
    cancelledAt: status === "cancelled" ? BASE_TIME : null,
    cancelledBy: status === "cancelled" ? "passenger" : null,
    cancelReason: status === "cancelled" ? "changed_plans" : null,
    cancelFeeApplicable: false,
    excludedDriverIds: [],
    ...overrides,
  };
}

describe("Конечный автомат заказа — чистое функциональное ядро decide() (Фаза 7)", () => {
  const ALL_STATUSES: OrderStatus[] = [
    "searching",
    "driver_assigned",
    "driver_arrived",
    "in_progress",
    "completed",
    "cancelled",
    "no_drivers_found",
  ];
  const ALL_ACTORS: Array<{ type: OrderActorType; id: string | null }> = [
    { type: "passenger", id: PASSENGER },
    { type: "driver", id: DRIVER },
    { type: "system", id: null },
    { type: "admin", id: ADMIN },
  ];

  const SAMPLE_COMMANDS: OrderCommand[] = [
    {
      type: "assign",
      driverId: DRIVER,
      vehicleId: VEHICLE,
      driver: { firstName: "Рустам" },
      vehicle: { make: "Chevrolet", model: "Cobalt", color: "белый", plateDisplay: "01 A 123 BC" },
    },
    { type: "driver_cancel", reason: "car_problem" },
    { type: "search_timeout" },
    { type: "arrive", location: { lat: 41.3111, lon: 69.2797 } },
    { type: "start" },
    { type: "complete" },
    { type: "cancel", reason: "changed_plans" },
    { type: "no_show" },
    { type: "admin_cancel", reason: "test" },
  ];

  it("полный перебор 7 состояний × 9 событий × 4 роли без обращения к БД", () => {
    const allowedTransitions = new Set([
      "searching:assign:system",
      "searching:assign:admin",
      "searching:search_timeout:system",
      "searching:cancel:passenger",
      "searching:admin_cancel:admin",
      "searching:admin_cancel:system",
      "driver_assigned:driver_cancel:driver",
      "driver_assigned:arrive:driver",
      "driver_assigned:cancel:passenger",
      "driver_assigned:admin_cancel:admin",
      "driver_assigned:admin_cancel:system",
      "driver_arrived:start:driver",
      "driver_arrived:cancel:passenger",
      "driver_arrived:no_show:driver",
      "driver_arrived:admin_cancel:admin",
      "driver_arrived:admin_cancel:system",
      "in_progress:complete:driver",
      "in_progress:admin_cancel:admin",
      "in_progress:admin_cancel:system",
    ]);

    const noOpCombinations = new Set([
      "driver_assigned:search_timeout:system",
      "driver_arrived:search_timeout:system",
      "in_progress:search_timeout:system",
      "completed:search_timeout:system",
      "cancelled:search_timeout:system",
      "no_drivers_found:search_timeout:system",
      "cancelled:cancel:passenger",
      "cancelled:admin_cancel:admin",
    ]);

    const after6Min = new Date(BASE_TIME.getTime() + 6 * 60_000);

    for (const status of ALL_STATUSES) {
      for (const cmd of SAMPLE_COMMANDS) {
        for (const actor of ALL_ACTORS) {
          const key = `${status}:${cmd.type}:${actor.type}`;
          const order = makeOrder(status);
          if (allowedTransitions.has(key)) {
            const d = decide(order, cmd, actor, after6Min);
            expect(d.noOp, key).toBe(false);
          } else if (noOpCombinations.has(key)) {
            const d = decide(order, cmd, actor, after6Min);
            expect(d.noOp, key).toBe(true);
          } else {
            expect(() => decide(order, cmd, actor, after6Min), key).toThrowError();
          }
        }
      }
    }
  });

  it("политика отмены: searching бесплатно, driver_assigned ≤ 2 мин бесплатно, > 2 мин платно, driver_arrived платно", () => {
    const d1 = decide(
      makeOrder("searching"),
      { type: "cancel", reason: "changed_plans" },
      { type: "passenger", id: PASSENGER },
      BASE_TIME,
    );
    expect(d1.noOp === false && d1.patch.cancelFeeApplicable).toBe(false);

    const d2 = decide(
      makeOrder("driver_assigned"),
      { type: "cancel", reason: "changed_plans" },
      { type: "passenger", id: PASSENGER },
      new Date(BASE_TIME.getTime() + 90_000),
    );
    expect(d2.noOp === false && d2.patch.cancelFeeApplicable).toBe(false);

    const d3 = decide(
      makeOrder("driver_assigned"),
      { type: "cancel", reason: "changed_plans" },
      { type: "passenger", id: PASSENGER },
      new Date(BASE_TIME.getTime() + 180_000),
    );
    expect(d3.noOp === false && d3.patch.cancelFeeApplicable).toBe(true);

    const d4 = decide(
      makeOrder("driver_arrived"),
      { type: "cancel", reason: "changed_plans" },
      { type: "passenger", id: PASSENGER },
      BASE_TIME,
    );
    expect(d4.noOp === false && d4.patch.cancelFeeApplicable).toBe(true);
  });

  it("guards: arrive дальше 150 м → TOO_FAR_FROM_PICKUP (422); no_show раньше 5 мин → 409; driver_cancel исключает водителя", () => {
    expect(() =>
      decide(
        makeOrder("driver_assigned"),
        { type: "arrive", location: { lat: 41.32, lon: 69.2797 } },
        { type: "driver", id: DRIVER },
        BASE_TIME,
      ),
    ).toThrowError(/Слишком далеко/);

    expect(() =>
      decide(
        makeOrder("driver_arrived"),
        { type: "no_show" },
        { type: "driver", id: DRIVER },
        new Date(BASE_TIME.getTime() + 120_000),
      ),
    ).toThrowError(/5 минут/);

    const cancelledByDriver = decide(
      makeOrder("driver_assigned"),
      { type: "driver_cancel", reason: "car_problem" },
      { type: "driver", id: DRIVER },
      BASE_TIME,
    );
    expect(cancelledByDriver.noOp).toBe(false);
    if (!cancelledByDriver.noOp) {
      expect(cancelledByDriver.nextStatus).toBe("searching");
      expect(cancelledByDriver.patch.excludedDriverIds).toContain(DRIVER);
    }
  });
});
