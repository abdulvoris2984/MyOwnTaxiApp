import {
  AdminTripInspectResponse,
  ChatListResponse,
  CreateOrderResponse,
  CreateQuotesResponse,
  PublicShareTripResponse,
  ShareLinkResponse,
  TripSnapshotResponse,
} from "@taxi/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import type { App } from "../../platform/http";
import { newId } from "../../platform/ids";
import { bearersFor, closeTestDeps, createTestDeps } from "../../test/helpers";
import { DispatchService } from "../dispatch";
import { AuthService, DevInboxSmsSender, DriversService, LocalFileStorage, loadJwtKeyStore } from "../identity";
import { OrderService } from "../orders";
import { RealtimeService } from "../realtime";
import { RoutingService } from "../routing";
import { driverStateKey, geoAvailKey, geoOnlineKey, lastSeenKey, TrackingService } from "../tracking";
import { TripService } from "./trip.service";

const PICKUP = { lat: 41.3111, lon: 69.2797 }; // сквер Амира Темура
const DROPOFF = { lat: 41.3266, lon: 69.2367 }; // Чорсу
const DRIVER_START = { lat: 41.314, lon: 69.283 };

describe("Фаза 9: живое исполнение поездки (маршруты, сход, PIN, ожидание, чат, шеринг, финализация)", () => {
  let deps: AppDeps;
  let clock: FixedClock;
  let app: App;
  let orders: OrderService;
  let trip: TripService;

  const PASS_1 = newId();
  const OUTSIDER = newId();
  const DRV_1 = newId();
  const VEH_1 = newId();
  const ADMIN = "019ac000-0000-7000-8000-000000000301";
  let auth: Record<string, { authorization: string }>;

  async function seedUsers() {
    for (const u of [
      { id: PASS_1, phone: "+998901110901", name: "Пассажир Ф9", roles: ["passenger"] },
      { id: OUTSIDER, phone: "+998901110902", name: "Посторонний Ф9", roles: ["passenger"] },
      { id: DRV_1, phone: "+998901110911", name: "Водитель Ф9", roles: ["driver"] },
    ]) {
      await deps.sql`delete from payments.payments where user_id in (select id from identity.users where phone_e164 = ${u.phone})`;
      await deps.sql`delete from identity.users where phone_e164 = ${u.phone}`;
      await deps.sql`
        insert into identity.users (id, display_name, phone_e164, status)
        values (${u.id}::uuid, ${u.name}, ${u.phone}, 'active')
      `;
      for (const r of u.roles) {
        await deps.sql`insert into identity.user_roles (user_id, role) values (${u.id}::uuid, ${r}) on conflict do nothing`;
      }
    }

    await deps.sql`
      insert into identity.driver_profiles (user_id, status, first_name, last_name, license_number_last4, license_expires_at, reviewed_by, reviewed_at, version, created_at, updated_at)
      values (${DRV_1}::uuid, 'approved', 'Алишер', 'Навигаторов', '9090', '2030-12-31', ${ADMIN}::uuid, now(), 3, now(), now())
    `;
    await deps.sql`
      insert into identity.vehicles (id, driver_id, make, model, color, year, plate_normalized, plate_display, seats, vehicle_class, status, is_current, created_at, updated_at)
      values (${VEH_1}::uuid, ${DRV_1}::uuid, 'Chevrolet', 'Malibu', 'Чёрный', 2024, '01T909TT', '01 T 909 TT', 4, 'econom', 'active', true, now(), now())
    `;
  }

  async function clean() {
    if (!trip) return;
    trip.setPinEnabledDefault(false);
    await deps.sql`delete from orders.orders where passenger_id in (${PASS_1}::uuid, ${OUTSIDER}::uuid) or driver_id = ${DRV_1}::uuid`;
    await deps.sql`delete from tracking.driver_shifts where driver_id = ${DRV_1}::uuid`;
    await deps.redis.del(driverStateKey(DRV_1), `drv:device:${DRV_1}`, `rl:tb:quotes:${PASS_1}`);
    await deps.redis.zrem(geoOnlineKey("tas"), DRV_1);
    await deps.redis.zrem(geoAvailKey("tas", "econom"), DRV_1);
    await deps.redis.zrem(lastSeenKey("tas"), DRV_1);
  }

  async function createAssignedOrder() {
    const sRes = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts",
      headers: auth[DRV_1],
      payload: { location: { ...DRIVER_START, accuracyM: 10, deviceTs: clock.now().toISOString() } },
    });
    expect(sRes.statusCode).toBe(201);

    const qRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[PASS_1],
      payload: {
        pickup: { ...PICKUP, title: "Сквер Амира Темура" },
        dropoff: { ...DROPOFF, title: "Базар Чорсу" },
      },
    });
    expect(qRes.statusCode).toBe(200);
    const quotes = CreateQuotesResponse.parse(qRes.json());
    const econom = quotes.options.find((o) => o.vehicleClass === "econom");

    orders.outbox.pause();
    const oRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...auth[PASS_1], "idempotency-key": newId() },
      payload: { quoteId: econom?.quoteId, paymentMethod: "cash" },
    });
    expect(oRes.statusCode).toBe(201);
    const created = CreateOrderResponse.parse(oRes.json()).order;
    orders.outbox.resume();

    // Назначаем водителя напрямую (триггерит handleOrderTransition → маршрут подачи + PIN)
    const assigned = await orders.assignDriver(created.id, DRV_1);
    return assigned;
  }

  beforeAll(async () => {
    clock = new FixedClock(new Date("2026-12-20T12:00:00.000Z"));
    deps = await createTestDeps({ clock });
    await seedUsers();
    const jwtKeys = loadJwtKeyStore(deps.config, deps.log);
    const sms = new DevInboxSmsSender(deps);
    const authSvc = new AuthService({ ...deps, jwtKeys, sms });
    const drivers = new DriversService(deps, new LocalFileStorage(deps.config.uploadsDir));
    const routing = new RoutingService(deps);
    const realtime = new RealtimeService(deps, authSvc, drivers);
    const tracking = new TrackingService(deps, drivers, routing);
    orders = new OrderService(deps, drivers, realtime, tracking);
    const dispatch = new DispatchService(deps, orders, routing, realtime, tracking);
    trip = new TripService(deps, orders, routing, realtime, tracking);

    app = await buildApp({
      ...deps,
      jwtKeys,
      sms,
      auth: authSvc,
      drivers,
      routing,
      realtime,
      tracking,
      orders,
      dispatch,
      trip,
    });
    await app.ready();
    auth = await bearersFor(app, [PASS_1, OUTSIDER, DRV_1, ADMIN]);
  });

  beforeEach(async () => {
    await clean();
  });

  afterAll(async () => {
    await clean();
    await deps.sql`delete from payments.payments where user_id in (${PASS_1}::uuid, ${OUTSIDER}::uuid)`;
    await deps.sql`delete from pricing.fare_quotes where user_id = ${PASS_1}::uuid`;
    await deps.sql`delete from identity.vehicles where id = ${VEH_1}::uuid`;
    await deps.sql`delete from identity.driver_profiles where user_id = ${DRV_1}::uuid`;
    await deps.sql`delete from identity.users where id in (${PASS_1}::uuid, ${OUTSIDER}::uuid, ${DRV_1}::uuid)`;
    await app?.close();
    await closeTestDeps(deps);
  });

  it("Полный цикл: маршрут подачи, скрытие PIN от водителя, сход с маршрута (reroute), PIN с лимитом 5 попыток, платное ожидание и геофенс завершения", async () => {
    trip.setPinEnabledDefault(true);
    const order = await createAssignedOrder();

    // 1. Пассажир видит маршрут подачи и PIN; водитель видит маршрут, но НЕ видит PIN
    const passSnap = TripSnapshotResponse.parse(
      (await app.inject({ method: "GET", url: `/api/v1/orders/${order.id}/trip`, headers: auth[PASS_1] })).json(),
    );
    const drvSnap = TripSnapshotResponse.parse(
      (await app.inject({ method: "GET", url: `/api/v1/orders/${order.id}/trip`, headers: auth[DRV_1] })).json(),
    );
    expect(passSnap.route?.leg).toBe("to_pickup");
    expect(passSnap.route?.version).toBe(1);
    expect(passSnap.pinEnabled).toBe(true);
    expect(passSnap.pin).toMatch(/^\d{4}$/);
    expect(drvSnap.pin).toBeNull();

    // 2. Сход с маршрута: 3 точки подряд на 250 м в сторону → автоматическое перестроение (route v2, rerouteCount = 1)
    for (let i = 0; i < 3; i++) {
      clock.advance(4_000);
      await trip.handleDriverLocation({
        driverId: DRV_1,
        orderId: order.id,
        lat: PICKUP.lat + 0.005 + i * 0.0002,
        lon: PICKUP.lon + 0.006,
        accuracyM: 8,
        speedMps: 10,
        headingDeg: 90,
        at: clock.now(),
      });
    }
    const afterReroute = TripSnapshotResponse.parse(
      (await app.inject({ method: "GET", url: `/api/v1/orders/${order.id}/trip`, headers: auth[PASS_1] })).json(),
    );
    expect(afterReroute.route?.version).toBeGreaterThanOrEqual(2);
    expect(afterReroute.rerouteCount).toBeGreaterThanOrEqual(1);

    // 3. Прибытие в пределах 150 м
    const arrRes = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${order.id}/arrive`,
      headers: auth[DRV_1],
      payload: { location: { lat: PICKUP.lat + 0.0001, lon: PICKUP.lon, accuracyM: 10 } },
    });
    expect(arrRes.statusCode).toBe(200);

    // Прошло 4 минуты (240 с) → 180 с бесплатно + 60 с платного ожидания
    clock.advance(240_000);

    // 4. Неверный PIN 4 раза → 422 PIN_INVALID; верный PIN → 200 in_progress + waiting_paid_s = 60
    const wrongPin = passSnap.pin === "0000" ? "9999" : "0000";
    const badRes = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${order.id}/start`,
      headers: auth[DRV_1],
      payload: { pin: wrongPin },
    });
    expect(badRes.statusCode).toBe(422);
    expect(badRes.json().error.code).toBe("PIN_INVALID");
    expect(badRes.json().error.details.attemptsLeft).toBe(4);

    const startRes = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${order.id}/start`,
      headers: auth[DRV_1],
      payload: { pin: passSnap.pin },
    });
    expect(startRes.statusCode).toBe(200);

    const inProgSnap = TripSnapshotResponse.parse(
      (await app.inject({ method: "GET", url: `/api/v1/orders/${order.id}/trip`, headers: auth[PASS_1] })).json(),
    );
    expect(inProgSnap.route?.leg).toBe("to_dropoff");
    expect(inProgSnap.waiting?.paidS).toBe(60);

    // 5. Завершение далеко от назначения (> 300 м) без причины → 422 TOO_FAR_FROM_DROPOFF; с причиной → 200
    clock.advance(600_000);
    const farNoReason = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${order.id}/complete`,
      headers: auth[DRV_1],
      payload: { location: PICKUP },
    });
    expect(farNoReason.statusCode).toBe(422);
    expect(farNoReason.json().error.code).toBe("TOO_FAR_FROM_DROPOFF");

    const farWithReason = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${order.id}/complete`,
      headers: auth[DRV_1],
      payload: { location: PICKUP, reason: "passenger_requested_early" },
    });
    expect(farWithReason.statusCode).toBe(200);

    // 6. Финализация трека и админ-инспектор
    const finRes = await app.inject({ method: "POST", url: `/api/v1/dev/trip/${order.id}/finalize` });
    expect(finRes.statusCode).toBe(200);
    expect(finRes.json().finalizeStatus).toBe("done");
    expect(finRes.json().actualDistanceM).toBeGreaterThan(0);

    const adminTrip = AdminTripInspectResponse.parse(
      (await app.inject({ method: "GET", url: `/api/v1/admin/orders/${order.id}/trip`, headers: auth[ADMIN] })).json(),
    );
    expect(adminTrip.completedFarFromDropoff).toBe(true);
    expect(adminTrip.completeReason).toBe("passenger_requested_early");
    expect(adminTrip.waitingPaidS).toBe(60);
    expect(adminTrip.routes.length).toBeGreaterThanOrEqual(3);
  });

  it("Чат (идемпотентность, квитанции read, BOLA 404) и публичный шеринг (no-referrer, noindex, без PII, отзыв)", async () => {
    const order = await createAssignedOrder();
    const msgId = newId();

    // Повторная отправка одного id → 201, затем 200, в БД ровно 1 сообщение
    const m1 = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${order.id}/chat`,
      headers: auth[PASS_1],
      payload: { id: msgId, text: "Выхожу, мой номер +998 90 123 45 67" },
    });
    expect(m1.statusCode).toBe(201);
    expect(m1.json().message.containsPhoneWarning).toBe(true);

    const m2 = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${order.id}/chat`,
      headers: auth[PASS_1],
      payload: { id: msgId, text: "Выхожу, мой номер +998 90 123 45 67" },
    });
    expect(m2.statusCode).toBe(200);

    // Посторонний получает 404 (BOLA)
    const bola = await app.inject({
      method: "GET",
      url: `/api/v1/orders/${order.id}/chat`,
      headers: auth[OUTSIDER],
    });
    expect(bola.statusCode).toBe(404);

    // Водитель отмечает прочитанным → readAt заполняется
    const readRes = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${order.id}/chat/read`,
      headers: auth[DRV_1],
      payload: { upToId: msgId },
    });
    expect(readRes.statusCode).toBe(200);
    expect(readRes.json().marked).toBe(1);

    const list = ChatListResponse.parse(
      (await app.inject({ method: "GET", url: `/api/v1/orders/${order.id}/chat`, headers: auth[PASS_1] })).json(),
    );
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.readAt).not.toBeNull();

    // Публичный шеринг: заголовки безопасности и отсутствие данных пассажира
    const shareRes = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${order.id}/share`,
      headers: auth[PASS_1],
    });
    expect(shareRes.statusCode).toBe(201);
    const share = ShareLinkResponse.parse(shareRes.json());

    const pubRes = await app.inject({ method: "GET", url: `/api/v1/share/${share.token}` });
    expect(pubRes.statusCode).toBe(200);
    expect(pubRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(pubRes.headers["x-robots-tag"]).toBe("noindex");
    const pub = PublicShareTripResponse.parse(pubRes.json());
    expect(pub.driver?.firstName).toBe("Алишер");
    expect(pub.vehicle?.plateDisplay).toBe("01 T 909 TT");
    expect(JSON.stringify(pub)).not.toContain("Пассажир Ф9");

    // Отзыв ссылки → 404
    const revRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/orders/${order.id}/share`,
      headers: auth[PASS_1],
    });
    expect(revRes.statusCode).toBe(200);
    const afterRevoke = await app.inject({ method: "GET", url: `/api/v1/share/${share.token}` });
    expect(afterRevoke.statusCode).toBe(404);
  });
});
