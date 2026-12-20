import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import { newId } from "../../platform/ids";
import { bearerFor, buildApp, closeTestDeps, createTestDeps, scanAll } from "../../test/helpers";
import { DriversService, LocalFileStorage } from "../identity";
import { RoutingService } from "../routing";
import { cellR9Key, driverStateKey, geoAvailKey, geoOnlineKey } from "./lua";
import { TrackingService } from "./tracking.service";

const PASSENGER_1 = "019ac000-0000-7000-8000-000000000101";
const PASSENGER_2 = "019ac000-0000-7000-8000-000000000102";
const DRIVER_APPROVED = "019ac000-0000-7000-8000-000000000201"; // Рустам Алиев (approved, econom)
const DRIVER_SUSPENDED = "019ac000-0000-7000-8000-000000000205"; // временно переводим в suspended для проверки 403
const ADMIN_USER = "019ac000-0000-7000-8000-000000000301";

describe("Фаза 6: трекинг водителей (смены, Lua GEO+H3, Калман, телепорт, takeover, self-healing, stale, /match)", () => {
  let deps: AppDeps;
  let clock: FixedClock;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    clock = new FixedClock(new Date());
    deps = await createTestDeps({ clock });
    const oldKeys = await scanAll(deps.redis, "drv:*");
    if (oldKeys.length > 0) await deps.redis.del(...oldKeys);
    const idempKeys = await scanAll(deps.redis, "idemp:shift:*");
    if (idempKeys.length > 0) await deps.redis.del(...idempKeys);
    const etaKeys = await scanAll(deps.redis, "eta:nearby:*");
    if (etaKeys.length > 0) await deps.redis.del(...etaKeys);

    // Закрываем старые открытые смены тестовых водителей перед стартом
    await deps.sql`update tracking.driver_shifts set ended_at = now(), end_reason = 'recovered' where ended_at is null`;
    await deps.sql`update identity.driver_profiles set status = 'suspended' where user_id = ${DRIVER_SUSPENDED}::uuid`;

    const drivers = new DriversService(deps, new LocalFileStorage(deps.config.uploadsDir));
    const routing = new RoutingService(deps);
    const tracking = new TrackingService(deps, drivers, routing);
    deps.drivers = drivers;
    deps.routing = routing;
    deps.tracking = tracking;

    app = await buildApp(deps);
  });

  afterAll(async () => {
    await deps.sql`update identity.driver_profiles set status = 'approved' where user_id = ${DRIVER_SUSPENDED}::uuid`;
    await app?.close();
    await closeTestDeps(deps);
  });

  it("не допускает неодобренного водителя (403) и точку вне Ташкента (422), а одобренному открывает смену идемпотентно", async () => {
    const suspendedAuth = await bearerFor(app, DRIVER_SUSPENDED);
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts",
      headers: suspendedAuth,
      payload: {
        location: { lat: 41.3111, lon: 69.2797, accuracyM: 10, deviceTs: clock.now().toISOString() },
      },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("DRIVER_NOT_APPROVED");

    const driverAuth = await bearerFor(app, DRIVER_APPROVED);
    const outside = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts",
      headers: driverAuth,
      payload: {
        location: { lat: 39.6542, lon: 66.9597, accuracyM: 10, deviceTs: clock.now().toISOString() },
      },
    });
    expect(outside.statusCode).toBe(422);
    expect(outside.json().error.code).toBe("OUTSIDE_SERVICE_AREA");

    const idempKey = newId();
    const first = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts",
      headers: { ...driverAuth, "idempotency-key": idempKey },
      payload: {
        location: { lat: 41.3111, lon: 69.2797, accuracyM: 10, deviceTs: clock.now().toISOString() },
      },
    });
    expect(first.statusCode).toBe(201);
    const shift1 = first.json() as { shiftId: string; deviceSessionId: string; vehicleClass: string };

    // Повтор с тем же Idempotency-Key возвращает ту же самую смену
    const repeat = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts",
      headers: { ...driverAuth, "idempotency-key": idempKey },
      payload: {
        location: { lat: 41.3111, lon: 69.2797, accuracyM: 10, deviceTs: clock.now().toISOString() },
      },
    });
    expect(repeat.statusCode).toBe(201);
    expect(repeat.json().shiftId).toBe(shift1.shiftId);

    // Проверка Redis GEO + H3 + drv:state
    const hot = await deps.redis.hgetall(driverStateKey(DRIVER_APPROVED));
    expect(hot.status).toBe("online");
    expect(hot.shiftId).toBe(shift1.shiftId);
    expect(await deps.redis.zscore(geoOnlineKey("tas"), DRIVER_APPROVED)).not.toBeNull();
    expect(await deps.redis.zscore(geoAvailKey("tas", shift1.vehicleClass), DRIVER_APPROVED)).not.toBeNull();
    expect(await deps.redis.sismember(cellR9Key(hot.cellR9 ?? ""), DRIVER_APPROVED)).toBe(1);
  });

  it("конвейер GPS: перенос между ячейками H3 r9, отбраковка OUT_OF_ORDER / TELEPORT / LOW_ACCURACY и self-healing после удаления Redis", async () => {
    const driverAuth = await bearerFor(app, DRIVER_APPROVED);
    const stateRes = await app.inject({ method: "GET", url: "/api/v1/driver/state", headers: driverAuth });
    const state = stateRes.json() as { deviceSessionId: string; vehicleClass: string };
    expect(state.deviceSessionId).toBeTruthy();

    const tracking = deps.tracking;
    expect(tracking).toBeDefined();

    // Движемся по пр. Амира Темура на ~600 м севернее (пересекаем границу H3 r9!)
    const prevCell = await deps.redis.hget(driverStateKey(DRIVER_APPROVED), "cellR9");
    const routePts = [
      { lat: 41.3125, lon: 69.2797 },
      { lat: 41.314, lon: 69.2797 },
      { lat: 41.3155, lon: 69.2797 },
      { lat: 41.317, lon: 69.2797 },
    ];

    for (let i = 0; i < routePts.length; i++) {
      clock.advance(3_000);
      const pt = routePts[i] ?? { lat: 41.3111, lon: 69.2797 };
      const res = await (tracking as TrackingService).ingestLocationBatch(DRIVER_APPROVED, {
        v: 1,
        deviceSessionId: state.deviceSessionId,
        points: [
          {
            seq: 10 + i,
            lat: pt.lat,
            lon: pt.lon,
            accuracyM: 8,
            speedMps: 12,
            headingDeg: 0,
            deviceTs: clock.now().toISOString(),
            source: "sim",
          },
        ],
      });
      expect(res.accepted).toBe(1);
    }

    const nextCell = await deps.redis.hget(driverStateKey(DRIVER_APPROVED), "cellR9");
    expect(nextCell).not.toBe(prevCell);
    expect(await deps.redis.sismember(cellR9Key(prevCell ?? ""), DRIVER_APPROVED)).toBe(0);
    expect(await deps.redis.sismember(cellR9Key(nextCell ?? ""), DRIVER_APPROVED)).toBe(1);

    // 1. OUT_OF_ORDER (старый deviceTs)
    const oldTs = new Date(clock.now().getTime() - 10_000).toISOString();
    const ooo = await (tracking as TrackingService).ingestLocationBatch(DRIVER_APPROVED, {
      v: 1,
      deviceSessionId: state.deviceSessionId,
      points: [{ seq: 20, lat: 41.313, lon: 69.2797, accuracyM: 8, deviceTs: oldTs }],
    });
    expect(ooo.rejected[0]?.reason).toBe("OUT_OF_ORDER");

    // 2. TELEPORT (5 км за 2 с)
    clock.advance(2_000);
    const tp = await (tracking as TrackingService).ingestLocationBatch(DRIVER_APPROVED, {
      v: 1,
      deviceSessionId: state.deviceSessionId,
      points: [{ seq: 21, lat: 41.365, lon: 69.2797, accuracyM: 10, deviceTs: clock.now().toISOString() }],
    });
    expect(tp.rejected[0]?.reason).toBe("TELEPORT");

    // 3. LOW_ACCURACY (> 100 м)
    clock.advance(2_000);
    const lowAcc = await (tracking as TrackingService).ingestLocationBatch(DRIVER_APPROVED, {
      v: 1,
      deviceSessionId: state.deviceSessionId,
      points: [{ seq: 22, lat: 41.3175, lon: 69.2797, accuracyM: 180, deviceTs: clock.now().toISOString() }],
    });
    expect(lowAcc.rejected[0]?.reason).toBe("LOW_ACCURACY");

    // 4. Самовосстановление: удаляем горячее состояние из Redis → следующая точка восстанавливает смену из PG
    await deps.redis.del(driverStateKey(DRIVER_APPROVED));
    clock.advance(3_000);
    const healed = await (tracking as TrackingService).ingestLocationBatch(DRIVER_APPROVED, {
      v: 1,
      deviceSessionId: state.deviceSessionId,
      points: [
        { seq: 23, lat: 41.3182, lon: 69.2797, accuracyM: 8, speedMps: 11, deviceTs: clock.now().toISOString() },
      ],
    });
    expect(healed.accepted).toBe(1);
    expect(await deps.redis.hget(driverStateKey(DRIVER_APPROVED), "status")).toBe("online");
  });

  it("псевдонимизация nearby (разные pid в разных сессиях), ETA в карточках тарифов, пауза и takeover", async () => {
    const p1Auth = await bearerFor(app, PASSENGER_1);
    const p2Auth = await bearerFor(app, PASSENGER_2);

    const n1 = await app.inject({
      method: "GET",
      url: "/api/v1/drivers/nearby?lat=41.317&lon=69.28&class=econom&limit=10",
      headers: p1Auth,
    });
    const n2 = await app.inject({
      method: "GET",
      url: "/api/v1/drivers/nearby?lat=41.317&lon=69.28&class=econom&limit=10",
      headers: p2Auth,
    });
    expect(n1.statusCode).toBe(200);
    const body1 = n1.json() as { cars: Array<{ pid: string }>; nearestEtaS: number | null; count: number };
    const body2 = n2.json() as { cars: Array<{ pid: string }> };
    expect(body1.count).toBeGreaterThanOrEqual(1);
    expect(body1.cars[0]?.pid).not.toBe(DRIVER_APPROVED);
    expect(body1.cars[0]?.pid).not.toBe(body2.cars[0]?.pid);
    expect(body1.nearestEtaS).not.toBeNull();

    // Котировка тарифа заполняет etaToPickupS для класса econom
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: p1Auth,
      payload: {
        pickup: { lat: 41.317, lon: 69.28 },
        dropoff: { lat: 41.3266, lon: 69.2367 },
      },
    });
    expect(quoteRes.statusCode).toBe(200);
    const economOpt = (
      quoteRes.json() as { options: Array<{ vehicleClass: string; etaToPickupS: number | null }> }
    ).options.find((o) => o.vehicleClass === "econom");
    expect(economOpt?.etaToPickupS).not.toBeNull();

    // Пауза скрывает машину у пассажира, но оставляет в admin/drivers/live
    const driverAuth = await bearerFor(app, DRIVER_APPROVED);
    const adminAuth = await bearerFor(app, ADMIN_USER);
    const pauseRes = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts/current/pause",
      headers: driverAuth,
    });
    expect(pauseRes.statusCode).toBe(200);
    expect(pauseRes.json().status).toBe("paused");

    const afterPause = await app.inject({
      method: "GET",
      url: "/api/v1/drivers/nearby?lat=41.317&lon=69.28&class=econom",
      headers: p1Auth,
    });
    expect(afterPause.json().count).toBe(0);

    const liveAdmin = await app.inject({ method: "GET", url: "/api/v1/admin/drivers/live", headers: adminAuth });
    expect(liveAdmin.statusCode).toBe(200);
    expect(liveAdmin.json().items.some((d: { driverId: string }) => d.driverId === DRIVER_APPROVED)).toBe(true);

    // Возобновление и перехват устройства (takeover)
    const resumeRes = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts/current/resume",
      headers: driverAuth,
    });
    expect(resumeRes.statusCode).toBe(200);
    const oldDev = resumeRes.json().deviceSessionId as string;

    const takeoverRes = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts/current/takeover",
      headers: driverAuth,
    });
    expect(takeoverRes.statusCode).toBe(200);
    expect(takeoverRes.json().deviceSessionId).not.toBe(oldDev);

    // Старое устройство теперь получает DEVICE_NOT_ACTIVE
    clock.advance(2_000);
    const staleDevAttempt = await (deps.tracking as TrackingService).ingestLocationBatch(DRIVER_APPROVED, {
      v: 1,
      deviceSessionId: oldDev,
      points: [{ seq: 50, lat: 41.319, lon: 69.2797, accuracyM: 8, deviceTs: clock.now().toISOString() }],
    });
    expect(staleDevAttempt.rejected[0]?.reason).toBe("DEVICE_NOT_ACTIVE");
  });

  it("три трека (сырой / Калман / OSRM /match), протухание stale → stale_timeout и обслуживание партиций", async () => {
    const adminAuth = await bearerFor(app, ADMIN_USER);
    const trackRes = await app.inject({
      method: "GET",
      url: `/api/v1/admin/drivers/${DRIVER_APPROVED}/track?match=true`,
      headers: adminAuth,
    });
    expect(trackRes.statusCode).toBe(200);
    const track = trackRes.json() as {
      points: number;
      raw: { coordinates: unknown[] };
      filtered: { coordinates: unknown[] };
      matched: { coordinates: unknown[] };
      rejected: { teleport: number; lowAccuracy: number };
    };
    expect(track.points).toBeGreaterThanOrEqual(4);
    expect(track.raw.coordinates.length).toBeGreaterThanOrEqual(4);
    expect(track.filtered.coordinates.length).toBeGreaterThanOrEqual(4);
    expect(track.rejected.teleport).toBeGreaterThanOrEqual(1);
    expect(track.rejected.lowAccuracy).toBeGreaterThanOrEqual(1);

    // Протухание: +35 с → stale, +5 мин → offline (stale_timeout)
    clock.advance(35_000);
    const sweep1 = await (deps.tracking as TrackingService).sweepStaleDrivers();
    expect(sweep1.markedStale).toBe(1);
    expect(await deps.redis.hget(driverStateKey(DRIVER_APPROVED), "status")).toBe("stale");

    clock.advance(5 * 60_000);
    const sweep2 = await (deps.tracking as TrackingService).sweepStaleDrivers();
    expect(sweep2.endedOffline).toBe(1);
    expect(await deps.redis.exists(driverStateKey(DRIVER_APPROVED))).toBe(0);

    // Обслуживание партиций работает без ошибок
    const parts = await (deps.tracking as TrackingService).maintainPartitions(14);
    expect(Array.isArray(parts.created)).toBe(true);
    expect(Array.isArray(parts.dropped)).toBe(true);
  });
});
