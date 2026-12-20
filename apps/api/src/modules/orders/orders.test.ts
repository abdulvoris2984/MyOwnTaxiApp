import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import { newId } from "../../platform/ids";
import { bearerFor, buildApp, closeTestDeps, createTestDeps } from "../../test/helpers";
import { AuthService, DevInboxSmsSender, DriversService, LocalFileStorage, loadJwtKeyStore } from "../identity";
import { RealtimeService } from "../realtime";
import { RoutingService } from "../routing";
import { TrackingService } from "../tracking";
import { OrderService } from "./orders.service";

const PASSENGER_1 = "019ac000-0000-7000-8000-000000000101";
const PASSENGER_2 = "019ac000-0000-7000-8000-000000000102";
const DRIVER_1 = "019ac000-0000-7000-8000-000000000201";
const DRIVER_2 = "019ac000-0000-7000-8000-000000000202";
const ADMIN = "019ac000-0000-7000-8000-000000000301";

describe("Фаза 7: жизненный цикл заказа — Idempotency-Key, гонки, outbox, BOLA, keyset-история", () => {
  let deps: AppDeps;
  let clock: FixedClock;
  let orders: OrderService;
  let app: Awaited<ReturnType<typeof buildApp>>;

  async function createFreshQuote(auth: { authorization: string }): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth,
      payload: {
        pickup: { lat: 41.3111, lon: 69.2797, title: "Сквер Амира Темура" },
        dropoff: { lat: 41.3266, lon: 69.2367, title: "Базар Чорсу" },
      },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { options: Array<{ quoteId: string }> }).options[0]?.quoteId ?? "";
  }

  beforeAll(async () => {
    clock = new FixedClock(new Date());
    deps = await createTestDeps({ clock });
    // Завершаем все активные заказы тестовых пользователей перед прогоном
    await deps.sql`
      update orders.orders
      set status = 'cancelled', cancelled_at = now(), cancelled_by = 'system', cancel_reason = 'other'
      where status in ('searching', 'driver_assigned', 'driver_arrived', 'in_progress')
    `;

    const jwtKeys = loadJwtKeyStore(deps.config, deps.log);
    const sms = new DevInboxSmsSender(deps);
    const auth = new AuthService({ ...deps, jwtKeys, sms });
    const drivers = new DriversService(deps, new LocalFileStorage(deps.config.uploadsDir));
    const routing = new RoutingService(deps);
    const realtime = new RealtimeService(deps, auth, drivers);
    const tracking = new TrackingService(deps, drivers, routing);
    orders = new OrderService(deps, drivers, realtime, tracking);

    app = await buildApp({ ...deps, jwtKeys, sms, auth, drivers, routing, realtime, tracking, orders });
  });

  afterAll(async () => {
    await app?.close();
    await closeTestDeps(deps);
  });

  it("Idempotency-Key: параллельный двойной клик создаёт ровно 1 заказ; чужое тело → 422; второй активный заказ → 409", async () => {
    const p1Auth = await bearerFor(app, PASSENGER_1);
    const quote1 = await createFreshQuote(p1Auth);
    const key = newId();

    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/orders",
        headers: { ...p1Auth, "idempotency-key": key },
        payload: { quoteId: quote1, pickupEntrance: "2", paymentMethod: "cash" },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/orders",
        headers: { ...p1Auth, "idempotency-key": key },
        payload: { quoteId: quote1, pickupEntrance: "2", paymentMethod: "cash" },
      }),
    ]);

    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    expect(r1.json().order.id).toBe(r2.json().order.id);
    const orderId = r1.json().order.id as string;

    // Тот же ключ с другим телом → 422 IDEMPOTENCY_KEY_REUSED
    const quote2 = await createFreshQuote(p1Auth);
    const reused = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...p1Auth, "idempotency-key": key },
      payload: { quoteId: quote2, paymentMethod: "cash" },
    });
    expect(reused.statusCode).toBe(422);
    expect(reused.json().error.code).toBe("IDEMPOTENCY_KEY_REUSED");

    // Новый ключ при активном заказе → 409 ACTIVE_ORDER_EXISTS (ограничение частичного UNIQUE индекса БД)
    const secondActive = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...p1Auth, "idempotency-key": newId() },
      payload: { quoteId: quote2, paymentMethod: "cash" },
    });
    expect(secondActive.statusCode).toBe(409);
    expect(secondActive.json().error.code).toBe("ACTIVE_ORDER_EXISTS");

    // Защита от BOLA: другой пассажир получает 404
    const p2Auth = await bearerFor(app, PASSENGER_2);
    const foreign = await app.inject({ method: "GET", url: `/api/v1/orders/${orderId}`, headers: p2Auth });
    expect(foreign.statusCode).toBe(404);
  });

  it("полный цикл поездки: assign → driver_cancel → повторный assign другому → arrive → start → complete + outbox pause/resume", async () => {
    const p1Auth = await bearerFor(app, PASSENGER_1);
    const d1Auth = await bearerFor(app, DRIVER_1);
    const d2Auth = await bearerFor(app, DRIVER_2);
    const adminAuth = await bearerFor(app, ADMIN);

    const activeRes = await app.inject({ method: "GET", url: "/api/v1/orders/active", headers: p1Auth });
    const orderId = activeRes.json().order.id as string;

    // Ставим outbox на паузу, назначаем DRIVER_1, проверяем, что событие копится в outbox с published_at = NULL
    orders.outbox.pause();
    const assign1 = await app.inject({
      method: "POST",
      url: `/api/v1/dev/orders/${orderId}/assign`,
      payload: { driverId: DRIVER_1 },
    });
    expect(assign1.statusCode).toBe(200);
    expect(assign1.json().order.status).toBe("driver_assigned");
    expect(assign1.json().order.vehicle.plateDisplay).toBe("01 A 123 BC");

    const statsPaused = await orders.getOutboxStats();
    expect(statsPaused.pending).toBeGreaterThanOrEqual(1);

    // Снимаем паузу — все накопленные события публикуются
    orders.outbox.resume();
    await orders.outbox.processBatch(50);
    const statsResumed = await orders.getOutboxStats();
    expect(statsResumed.pending).toBe(0);

    // DRIVER_1 отказывается → заказ возвращается в searching, а DRIVER_1 попадает в excluded
    const dCancel = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${orderId}/cancel`,
      headers: d1Auth,
      payload: { reason: "car_problem" },
    });
    expect(dCancel.statusCode).toBe(200);
    expect(dCancel.json().order.status).toBe("searching");

    // Попытка снова назначить DRIVER_1 → 409 INVALID_STATE_TRANSITION
    const reAssignSame = await app.inject({
      method: "POST",
      url: `/api/v1/dev/orders/${orderId}/assign`,
      payload: { driverId: DRIVER_1 },
    });
    expect(reAssignSame.statusCode).toBe(409);

    // Назначаем DRIVER_2
    const assign2 = await app.inject({
      method: "POST",
      url: `/api/v1/dev/orders/${orderId}/assign`,
      payload: { driverId: DRIVER_2 },
    });
    expect(assign2.statusCode).toBe(200);
    expect(assign2.json().order.status).toBe("driver_assigned");

    // Arrive далеко (1 км) → 422 TOO_FAR_FROM_PICKUP
    const tooFar = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${orderId}/arrive`,
      headers: d2Auth,
      payload: { location: { lat: 41.325, lon: 69.2797, accuracyM: 10 } },
    });
    expect(tooFar.statusCode).toBe(422);
    expect(tooFar.json().error.code).toBe("TOO_FAR_FROM_PICKUP");

    // Arrive рядом (20 м) → driver_arrived → start → complete
    const arrived = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${orderId}/arrive`,
      headers: d2Auth,
      payload: { location: { lat: 41.3112, lon: 69.2797, accuracyM: 10 } },
    });
    expect(arrived.statusCode).toBe(200);
    expect(arrived.json().order.status).toBe("driver_arrived");

    const started = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${orderId}/start`,
      headers: d2Auth,
      payload: {},
    });
    expect(started.statusCode).toBe(200);
    expect(started.json().order.status).toBe("in_progress");

    const completed = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${orderId}/complete`,
      headers: d2Auth,
      payload: { location: { lat: 41.3266, lon: 69.2367, accuracyM: 10 } },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json().order.status).toBe("completed");

    // Админ видит полный журнал переходов (7 событий: create, assign, driver_cancel, assign, arrive, start, complete) и outbox
    const adminDetails = await app.inject({
      method: "GET",
      url: `/api/v1/admin/orders/${orderId}`,
      headers: adminAuth,
    });
    expect(adminDetails.statusCode).toBe(200);
    expect(adminDetails.json().events.length).toBe(7);
    expect(adminDetails.json().outbox.length).toBe(7);

    // Попытка отменить завершённый заказ → 409
    const cancelCompleted = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${orderId}/cancel`,
      headers: p1Auth,
      payload: { reason: "changed_plans" },
    });
    expect(cancelCompleted.statusCode).toBe(409);
  });

  it("гонка отмены и назначения: оптимистичная блокировка пропускает ровно один переход, второй получает 409", async () => {
    const p1Auth = await bearerFor(app, PASSENGER_1);
    const quote = await createFreshQuote(p1Auth);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...p1Auth, "idempotency-key": newId() },
      payload: { quoteId: quote, paymentMethod: "cash" },
    });
    expect(created.statusCode).toBe(201);
    const orderId = created.json().order.id as string;

    // Одновременный запуск passengerCancel и assignDriver с задержкой коммита 80 мс
    orders.setDevCommitDelayMs(80);
    const [cancelRes, assignRes] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/orders/${orderId}/cancel`,
        headers: p1Auth,
        payload: { reason: "changed_plans", expectedVersion: 1 },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/dev/orders/${orderId}/assign`,
        payload: { driverId: DRIVER_1 },
      }),
    ]);
    orders.setDevCommitDelayMs(0);

    const statuses = [cancelRes.statusCode, assignRes.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    // Повторная отмена (если заказ был отменён) или очистка
    const finalOrder = await app.inject({ method: "GET", url: `/api/v1/orders/${orderId}`, headers: p1Auth });
    const status = finalOrder.json().order.status as string;
    expect(["cancelled", "driver_assigned"]).toContain(status);
    if (status === "driver_assigned") {
      await app.inject({
        method: "POST",
        url: `/api/v1/orders/${orderId}/cancel`,
        headers: p1Auth,
        payload: { reason: "changed_plans" },
      });
    } else {
      // Повторная отмена уже отменённого заказа → 200 идемпотентно
      const repeatCancel = await app.inject({
        method: "POST",
        url: `/api/v1/orders/${orderId}/cancel`,
        headers: p1Auth,
        payload: { reason: "changed_plans" },
      });
      expect(repeatCancel.statusCode).toBe(200);
    }
  });

  it("таймаут поиска переводит searching → no_drivers_found, а история заказов отдаётся с keyset-курсором", async () => {
    const p1Auth = await bearerFor(app, PASSENGER_1);
    const quote = await createFreshQuote(p1Auth);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...p1Auth, "idempotency-key": newId() },
      payload: { quoteId: quote, paymentMethod: "cash" },
    });
    const orderId = created.json().order.id as string;

    const timedOut = await orders.handleSearchTimeout(orderId);
    expect(timedOut?.status).toBe("no_drivers_found");

    // Keyset-пагинация истории (limit=1) без дублей
    const page1 = await app.inject({ method: "GET", url: "/api/v1/orders?limit=1", headers: p1Auth });
    expect(page1.statusCode).toBe(200);
    const b1 = page1.json() as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(b1.items.length).toBe(1);
    expect(b1.nextCursor).toBeTruthy();

    const page2 = await app.inject({
      method: "GET",
      url: `/api/v1/orders?limit=1&cursor=${encodeURIComponent(b1.nextCursor ?? "")}`,
      headers: p1Auth,
    });
    expect(page2.statusCode).toBe(200);
    const b2 = page2.json() as { items: Array<{ id: string }> };
    expect(b2.items.length).toBe(1);
    expect(b2.items[0]?.id).not.toBe(b1.items[0]?.id);
  });
});
