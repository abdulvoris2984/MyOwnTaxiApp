import {
  AcceptOfferResponse,
  CreateOrderResponse,
  CreateQuotesResponse,
  CurrentOfferResponse,
  DispatchSessionInspectResponse,
  InvariantsReportResponse,
} from "@taxi/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import type { App } from "../../platform/http";
import { newId } from "../../platform/ids";
import { bearersFor, closeTestDeps, createTestDeps } from "../../test/helpers";
import { AuthService, DevInboxSmsSender, DriversService, LocalFileStorage, loadJwtKeyStore } from "../identity";
import { OrderService } from "../orders";
import { RealtimeService } from "../realtime";
import { RoutingService } from "../routing";
import { driverStateKey, geoAvailKey, geoOnlineKey, lastSeenKey, TrackingService } from "../tracking";
import { DispatchService } from "./dispatch.service";

const PICKUP_CENTER = { lat: 41.3111, lon: 69.2797 }; // сквер Амира Темура
const DROPOFF_POINT = { lat: 41.2995, lon: 69.2401 }; // Chilonzor

// Два водителя рядом с точкой подачи (A ближе, B чуть дальше)
const DRIVER_A_POS = { lat: 41.3121, lon: 69.2805 };
const DRIVER_B_POS = { lat: 41.3168, lon: 69.286 };

function createBarrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, release: resolve };
}

describe("Фаза 8: диспетчеризация v1, детерминированные гонки и инварианты", () => {
  let deps: AppDeps;
  let clock: FixedClock;
  let app: App;
  let orders: OrderService;
  let dispatch: DispatchService;

  // Изолированные пользователи (не пересекаются с параллельными тестами других фаз)
  const PASS_1 = newId();
  const PASS_2 = newId();
  const DRV_A = newId();
  const DRV_B = newId();
  const ADMIN = "019ac000-0000-7000-8000-000000000301";
  const VEH_A = newId();
  const VEH_B = newId();

  let auth: Record<string, { authorization: string }>;
  const createdOrderIds: string[] = [];

  async function seedIsolatedUsers() {
    const users = [
      { id: PASS_1, phone: "+998901110801", name: "Тест Пассажир 1", roles: ["passenger"] },
      { id: PASS_2, phone: "+998901110802", name: "Тест Пассажир 2", roles: ["passenger"] },
      { id: DRV_A, phone: "+998901110811", name: "Водитель Альфа", roles: ["driver"] },
      { id: DRV_B, phone: "+998901110812", name: "Водитель Бета", roles: ["driver"] },
    ];
    for (const u of users) {
      await deps.sql`delete from identity.users where phone_e164 = ${u.phone}`;
      await deps.sql`
        insert into identity.users (id, display_name, phone_e164, status)
        values (${u.id}::uuid, ${u.name}, ${u.phone}, 'active')
      `;
      for (const role of u.roles) {
        await deps.sql`
          insert into identity.user_roles (user_id, role)
          values (${u.id}::uuid, ${role})
          on conflict do nothing
        `;
      }
    }

    for (const d of [
      { id: DRV_A, vehId: VEH_A, first: "Альфа", plate: "01D801AA", display: "01 D 801 AA", model: "Cobalt" },
      { id: DRV_B, vehId: VEH_B, first: "Бета", plate: "01D802BB", display: "01 D 802 BB", model: "Lacetti" },
    ]) {
      await deps.sql`
        insert into identity.driver_profiles (user_id, status, first_name, last_name, license_number_last4, license_expires_at, reviewed_by, reviewed_at, version, created_at, updated_at)
        values (${d.id}::uuid, 'approved', ${d.first}, 'Тестов', '8801', '2030-12-31', ${ADMIN}::uuid, now(), 3, now(), now())
      `;
      await deps.sql`
        insert into identity.vehicles (id, driver_id, make, model, color, year, plate_normalized, plate_display, seats, vehicle_class, status, is_current, created_at, updated_at)
        values (${d.vehId}::uuid, ${d.id}::uuid, 'Chevrolet', ${d.model}, 'Белый', 2023, ${d.plate}, ${d.display}, 4, 'econom', 'active', true, now(), now())
      `;
    }
  }

  async function cleanState() {
    if (!dispatch) return;
    dispatch.setTestHooks({});
    dispatch.updateConfig({
      strategy: "sequential",
      offerTtlS: 15,
      radiiM: [1500, 3000, 5000],
      roundPauseS: 5,
      declineCooldownS: 0,
      idleBonusWeight: 0,
    });
    dispatch.updateChaos({
      lockTtlMs: 30_000,
      pauseBeforeAssignCommitMs: 0,
      dropOfferEvents: false,
      failRedisAfterAccept: false,
      skipOfferTimeoutJob: false,
    });

    await deps.sql`delete from dispatch.offers where driver_id in (${DRV_A}::uuid, ${DRV_B}::uuid)`;
    await deps.sql`
      delete from orders.orders
      where passenger_id in (${PASS_1}::uuid, ${PASS_2}::uuid)
         or driver_id in (${DRV_A}::uuid, ${DRV_B}::uuid)
    `;
    await deps.sql`
      delete from tracking.driver_shifts
      where driver_id in (${DRV_A}::uuid, ${DRV_B}::uuid)
    `;
    for (const d of [DRV_A, DRV_B]) {
      await deps.redis.del(driverStateKey(d), `drv:device:${d}`, `drv:offer-cooldown:${d}`);
      await deps.redis.zrem(geoOnlineKey("tas"), d);
      await deps.redis.zrem(geoAvailKey("tas", "econom"), d);
      await deps.redis.zrem(lastSeenKey("tas"), d);
    }
    await deps.redis.del(`rl:tb:quotes:${PASS_1}`, `rl:tb:quotes:${PASS_2}`);
  }

  async function putDriverOnline(driverId: string, pos: { lat: number; lon: number }) {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts",
      headers: auth[driverId],
      payload: {
        location: {
          lat: pos.lat,
          lon: pos.lon,
          accuracyM: 10,
          deviceTs: clock.now().toISOString(),
        },
      },
    });
    expect(res.statusCode).toBe(201);
  }

  async function createSearchingOrder(passengerId: string, pickup = PICKUP_CENTER) {
    const qRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[passengerId],
      payload: {
        pickup: { ...pickup, title: "Сквер Амира Темура" },
        dropoff: { ...DROPOFF_POINT, title: "Чиланзар, 5" },
      },
    });
    expect(qRes.statusCode).toBe(200);
    const quotes = CreateQuotesResponse.parse(qRes.json());
    const econom = quotes.options.find((o) => o.vehicleClass === "econom");
    expect(econom).toBeDefined();

    const oRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...auth[passengerId], "idempotency-key": newId() },
      payload: { quoteId: econom?.quoteId, paymentMethod: "cash" },
    });
    expect(oRes.statusCode).toBe(201);
    const created = CreateOrderResponse.parse(oRes.json());
    createdOrderIds.push(created.order.id);
    // Доводим outbox вручную (в app.inject-тестах фоновый таймер не запускается)
    await orders.outbox.processBatch(20);
    return created.order;
  }

  beforeAll(async () => {
    clock = new FixedClock(new Date("2026-12-20T10:00:00.000Z"));
    deps = await createTestDeps({ clock });
    await seedIsolatedUsers();
    const jwtKeys = loadJwtKeyStore(deps.config, deps.log);
    const sms = new DevInboxSmsSender(deps);
    const authSvc = new AuthService({ ...deps, jwtKeys, sms });
    const drivers = new DriversService(deps, new LocalFileStorage(deps.config.uploadsDir));
    const routing = new RoutingService(deps);
    const realtime = new RealtimeService(deps, authSvc, drivers);
    const tracking = new TrackingService(deps, drivers, routing);
    orders = new OrderService(deps, drivers, realtime, tracking);
    dispatch = new DispatchService(deps, orders, routing, realtime, tracking);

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
    });
    await app.ready();
    auth = await bearersFor(app, [PASS_1, PASS_2, DRV_A, DRV_B, ADMIN]);
  });

  beforeEach(async () => {
    await cleanState();
  });

  afterAll(async () => {
    await cleanState();
    await deps.sql`delete from pricing.fare_quotes where user_id in (${PASS_1}::uuid, ${PASS_2}::uuid)`;
    await deps.sql`delete from identity.vehicles where id in (${VEH_A}::uuid, ${VEH_B}::uuid)`;
    await deps.sql`delete from identity.driver_profiles where user_id in (${DRV_A}::uuid, ${DRV_B}::uuid)`;
    await deps.sql`delete from identity.users where id in (${PASS_1}::uuid, ${PASS_2}::uuid, ${DRV_A}::uuid, ${DRV_B}::uuid)`;
    await app?.close();
    await closeTestDeps(deps);
  });

  it("Последовательная раздача: ближайший А получает оффер → отклоняет → Б получает и принимает + двойное accept идемпотентно", async () => {
    await putDriverOnline(DRV_A, DRIVER_A_POS);
    await putDriverOnline(DRV_B, DRIVER_B_POS);

    const order = await createSearchingOrder(PASS_1);

    // А должен получить оффер, Б — нет
    const curA = CurrentOfferResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/driver/offers/current", headers: auth[DRV_A] })).json(),
    );
    const curB = CurrentOfferResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/driver/offers/current", headers: auth[DRV_B] })).json(),
    );
    expect(curA.offer?.orderId).toBe(order.id);
    expect(curB.offer).toBeNull();

    // А отклоняет оффер → Б мгновенно получает следующий оффер
    const decRes = await app.inject({
      method: "POST",
      url: `/api/v1/driver/offers/${curA.offer?.offerId}/decline`,
      headers: auth[DRV_A],
      payload: { reason: "too_far" },
    });
    expect(decRes.statusCode).toBe(204);

    const curB2 = CurrentOfferResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/driver/offers/current", headers: auth[DRV_B] })).json(),
    );
    expect(curB2.offer?.orderId).toBe(order.id);

    // Двойное параллельное «Принять» от Б (гонка №4) → оба 200 с тем же заказом
    const offerBId = curB2.offer?.offerId ?? "";
    const [acc1, acc2] = await Promise.all([
      app.inject({ method: "POST", url: `/api/v1/driver/offers/${offerBId}/accept`, headers: auth[DRV_B] }),
      app.inject({ method: "POST", url: `/api/v1/driver/offers/${offerBId}/accept`, headers: auth[DRV_B] }),
    ]);
    expect(acc1.statusCode).toBe(200);
    expect(acc2.statusCode).toBe(200);
    const ord1 = AcceptOfferResponse.parse(acc1.json()).order;
    const ord2 = AcceptOfferResponse.parse(acc2.json()).order;
    expect(ord1.id).toBe(order.id);
    expect(ord1.status).toBe("driver_assigned");
    expect(ord2.version).toBe(ord1.version);

    // Инспектор сессии показывает оба оффера (declined + accepted) и кандидатов из OSRM /table
    const inspRes = await app.inject({
      method: "GET",
      url: `/api/v1/admin/dispatch/sessions/${order.id}`,
      headers: auth[ADMIN],
    });
    expect(inspRes.statusCode).toBe(200);
    const insp = DispatchSessionInspectResponse.parse(inspRes.json());
    expect(insp.session.status).toBe("completed");
    expect(insp.offers.map((o) => o.status)).toEqual(["declined", "accepted"]);
    expect(insp.session.candidates.length).toBeGreaterThanOrEqual(1);

    const inv = InvariantsReportResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/dev/invariants" })).json(),
    );
    expect(inv.ok).toBe(true);
  });

  it("Гонка №1: два параллельных заказа рядом с одним водителем → Lua CAS отдаёт его ровно одному заказу", async () => {
    await putDriverOnline(DRV_A, DRIVER_A_POS);

    // Отключаем автозапуск outbox на момент создания обоих заказов, затем запускаем два шага диспетчера одновременно
    orders.outbox.pause();
    const o1 = await createSearchingOrder(PASS_1);
    const o2 = await createSearchingOrder(PASS_2);
    orders.outbox.resume();

    // Барьер: оба диспетчера сначала находят одного и того же кандидата DRV_A, затем одновременно идут в Lua CAS
    let arrived = 0;
    const gate = createBarrier();
    dispatch.setTestHooks({
      afterCandidateSearch: async () => {
        arrived += 1;
        if (arrived >= 2) gate.release();
        await gate.promise;
      },
    });

    const [r1, r2] = await Promise.all([dispatch.runDispatchStep(o1.id), dispatch.runDispatchStep(o2.id)]);
    dispatch.setTestHooks({});

    expect(r1.offered + r2.offered).toBe(1);
    const offers = await deps.sql<Array<{ orderId: string }>>`
      select order_id as "orderId" from dispatch.offers where driver_id = ${DRV_A}::uuid and status = 'pending'
    `;
    expect(offers).toHaveLength(1);

    const inv = await dispatch.checkInvariants();
    expect(inv.ok).toBe(true);
  });

  it("Гонка №2: принятие против таймаута — оба чередования детерминированы, инварианты целы", async () => {
    // Чередование 1: accept доходит до барьера, timeout побеждает первым → accept получает 410 OFFER_EXPIRED
    await putDriverOnline(DRV_A, DRIVER_A_POS);
    await createSearchingOrder(PASS_1);
    const cur1 = await dispatch.getCurrentOffer(DRV_A);
    const offerId1 = cur1.offer?.offerId ?? "";

    const atCommit = createBarrier();
    const letAcceptProceed = createBarrier();
    dispatch.setTestHooks({
      beforeAcceptCommit: async () => {
        atCommit.release();
        await letAcceptProceed.promise;
      },
    });

    const acceptPromise = app.inject({
      method: "POST",
      url: `/api/v1/driver/offers/${offerId1}/accept`,
      headers: auth[DRV_A],
    });
    await atCommit.promise;

    // Таймаут срабатывает пока accept ждёт на барьере
    const didExpire = await dispatch.expireOffer(offerId1);
    expect(didExpire).toBe(true);

    letAcceptProceed.release();
    const accRes = await acceptPromise;
    expect(accRes.statusCode).toBe(410);
    expect(accRes.json().error.code).toBe("OFFER_EXPIRED");
    expect((await dispatch.checkInvariants()).ok).toBe(true);

    // Чередование 2: timeout ждёт на барьере, accept побеждает первым → timeout становится no-op
    await cleanState();
    await putDriverOnline(DRV_A, DRIVER_A_POS);
    await createSearchingOrder(PASS_1);
    const cur2 = await dispatch.getCurrentOffer(DRV_A);
    const offerId2 = cur2.offer?.offerId ?? "";

    const atTimeout = createBarrier();
    const letTimeoutProceed = createBarrier();
    dispatch.setTestHooks({
      beforeTimeoutUpdate: async () => {
        atTimeout.release();
        await letTimeoutProceed.promise;
      },
    });

    const timeoutPromise = dispatch.expireOffer(offerId2);
    await atTimeout.promise;

    const accRes2 = await app.inject({
      method: "POST",
      url: `/api/v1/driver/offers/${offerId2}/accept`,
      headers: auth[DRV_A],
    });
    expect(accRes2.statusCode).toBe(200);

    letTimeoutProceed.release();
    expect(await timeoutPromise).toBe(false);
    expect((await dispatch.checkInvariants()).ok).toBe(true);
  });

  it("Гонка №3 (отмена пассажира vs принятие) и Гонка №9 (уход водителя со смены с оффером)", async () => {
    // Гонка №3: пассажир отменяет, пока водитель жмёт «Принять»
    await putDriverOnline(DRV_A, DRIVER_A_POS);
    const order = await createSearchingOrder(PASS_1);
    const cur = await dispatch.getCurrentOffer(DRV_A);
    const offerId = cur.offer?.offerId ?? "";

    const atAccept = createBarrier();
    const releaseAccept = createBarrier();
    dispatch.setTestHooks({
      beforeAcceptCommit: async () => {
        atAccept.release();
        await releaseAccept.promise;
      },
    });

    const acceptPromise = app.inject({
      method: "POST",
      url: `/api/v1/driver/offers/${offerId}/accept`,
      headers: auth[DRV_A],
    });
    await atAccept.promise;

    // Пассажир отменяет заказ до коммита accept
    const cancelRes = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${order.id}/cancel`,
      headers: auth[PASS_1],
      payload: { reason: "changed_plans", expectedVersion: order.version },
    });
    expect(cancelRes.statusCode).toBe(200);
    await orders.outbox.processBatch(20);

    releaseAccept.release();
    const accAfterCancel = await acceptPromise;
    expect(accAfterCancel.statusCode).toBe(409);
    expect(accAfterCancel.json().error.code).toBe("ORDER_NO_LONGER_AVAILABLE");
    expect((await dispatch.checkInvariants()).ok).toBe(true);

    // Гонка №9: водитель А получил оффер и ушёл с линии → оффер failed, Б получает оффер сразу
    await cleanState();
    await putDriverOnline(DRV_A, DRIVER_A_POS);
    await putDriverOnline(DRV_B, DRIVER_B_POS);
    const order2 = await createSearchingOrder(PASS_1);
    expect((await dispatch.getCurrentOffer(DRV_A)).offer?.orderId).toBe(order2.id);

    const endRes = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts/current/end",
      headers: auth[DRV_A],
    });
    expect(endRes.statusCode).toBe(200);

    const curB = await dispatch.getCurrentOffer(DRV_B);
    expect(curB.offer?.orderId).toBe(order2.id);
    expect((await dispatch.checkInvariants()).ok).toBe(true);
  });

  it("Гонка №10 (broadcast: двое принимают одновременно) + сверщик чинит сиротский оффер и рассогласование Redis", async () => {
    await putDriverOnline(DRV_A, DRIVER_A_POS);
    await putDriverOnline(DRV_B, DRIVER_B_POS);

    // Включаем broadcast-стратегию: оба водителя получают оффер одновременно
    dispatch.updateConfig({ strategy: "broadcast", broadcastFanout: 2 });
    const order = await createSearchingOrder(PASS_1);

    const [offA, offB] = await Promise.all([dispatch.getCurrentOffer(DRV_A), dispatch.getCurrentOffer(DRV_B)]);
    expect(offA.offer?.orderId).toBe(order.id);
    expect(offB.offer?.orderId).toBe(order.id);

    // Хаос: после успешного accept намеренно НЕ обновляем Redis
    dispatch.updateChaos({ failRedisAfterAccept: true });

    const [resA, resB] = await Promise.all([
      app.inject({ method: "POST", url: `/api/v1/driver/offers/${offA.offer?.offerId}/accept`, headers: auth[DRV_A] }),
      app.inject({ method: "POST", url: `/api/v1/driver/offers/${offB.offer?.offerId}/accept`, headers: auth[DRV_B] }),
    ]);

    const codes = [resA.statusCode, resB.statusCode].sort();
    expect(codes).toEqual([200, 409]);

    // Проверяем, что сверщик обнаруживает и исправляет рассогласование Redis (`offered` → `assigned`)
    const beforeInv = await dispatch.checkInvariants();
    expect(beforeInv.ok).toBe(false);

    const rec = await dispatch.reconcile();
    expect(rec.fixes).toBeGreaterThanOrEqual(1);
    expect((await dispatch.checkInvariants()).ok).toBe(true);

    // Проверяем починку сиротского просроченного оффера (skipOfferTimeoutJob = true)
    await cleanState();
    await putDriverOnline(DRV_A, DRIVER_A_POS);
    dispatch.updateChaos({ skipOfferTimeoutJob: true });
    await createSearchingOrder(PASS_1);
    expect((await dispatch.getCurrentOffer(DRV_A)).offer).not.toBeNull();

    // Проматываем часы на +25 с (> offerTtlS 15 с + 5 с) и запускаем сверщик
    clock.advance(25_000);
    const recOrphan = await dispatch.reconcile();
    expect(recOrphan.details.some((d) => d.includes("expired orphan offer"))).toBe(true);
    expect((await dispatch.checkInvariants()).ok).toBe(true);
  });
});
