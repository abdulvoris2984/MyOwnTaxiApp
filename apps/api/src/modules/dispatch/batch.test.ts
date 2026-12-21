import {
  CreateOrderResponse,
  CreateQuotesResponse,
  DispatchBatchDetailResponse,
  DispatchBatchSummaryDto,
  DriverDestinationDto,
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

const PICKUP_1 = { lat: 41.3111, lon: 69.2797 }; // Центр (Амир Темур)
const PICKUP_2 = { lat: 41.3266, lon: 69.2367 }; // Чорсу (северо-запад)
const DROPOFF_SOUTH = { lat: 41.285, lon: 69.27 }; // Юг (Яккасарай)
const DROPOFF_NORTH = { lat: 41.355, lon: 69.285 }; // Север (Юнусабад)

const DRV_A_POS = { lat: 41.314, lon: 69.272 };
const DRV_B_POS = { lat: 41.309, lon: 69.286 };

describe("Фаза 12: батч-матчинг (Венгерский алгоритм), фильтр «домой» и индекс очереди цепочек", () => {
  let deps: AppDeps;
  let clock: FixedClock;
  let app: App;
  let orders: OrderService;
  let dispatch: DispatchService;

  const PASS_1 = newId();
  const PASS_2 = newId();
  const DRV_A = newId();
  const DRV_B = newId();
  const VEH_A = newId();
  const VEH_B = newId();
  const ADMIN = "019ac000-0000-7000-8000-000000000301";
  let auth: Record<string, { authorization: string }>;

  async function seedUsers() {
    for (const u of [
      { id: PASS_1, phone: "+998901111201", name: "Пассажир Ф12-1", roles: ["passenger"] },
      { id: PASS_2, phone: "+998901111202", name: "Пассажир Ф12-2", roles: ["passenger"] },
      { id: DRV_A, phone: "+998901111211", name: "Водитель Батч А", roles: ["driver"] },
      { id: DRV_B, phone: "+998901111212", name: "Водитель Батч Б", roles: ["driver"] },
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

    for (const d of [
      { id: DRV_A, vehId: VEH_A, first: "БатчА", plate: "01M121AA", display: "01 M 121 AA" },
      { id: DRV_B, vehId: VEH_B, first: "БатчБ", plate: "01M122BB", display: "01 M 122 BB" },
    ]) {
      await deps.sql`
        insert into identity.driver_profiles (user_id, status, first_name, last_name, license_number_last4, license_expires_at, reviewed_by, reviewed_at, version, created_at, updated_at)
        values (${d.id}::uuid, 'approved', ${d.first}, 'Тест', '1212', '2030-12-31', ${ADMIN}::uuid, now(), 3, now(), now())
      `;
      await deps.sql`
        insert into identity.vehicles (id, driver_id, make, model, color, year, plate_normalized, plate_display, seats, vehicle_class, status, is_current, created_at, updated_at)
        values (${d.vehId}::uuid, ${d.id}::uuid, 'Chevrolet', 'Onix', 'Белый', 2024, ${d.plate}, ${d.display}, 4, 'econom', 'active', true, now(), now())
      `;
    }
  }

  async function clean() {
    dispatch.updateConfig({ strategy: "batch", solver: "hungarian", radiiM: [1500, 3000, 8000] });
    await deps.sql`delete from dispatch.driver_destinations where driver_id in (${DRV_A}::uuid, ${DRV_B}::uuid)`;
    await deps.sql`delete from dispatch.offers where driver_id in (${DRV_A}::uuid, ${DRV_B}::uuid)`;
    await deps.sql`delete from orders.orders where passenger_id in (${PASS_1}::uuid, ${PASS_2}::uuid) or driver_id in (${DRV_A}::uuid, ${DRV_B}::uuid)`;
    await deps.sql`delete from tracking.driver_shifts where driver_id in (${DRV_A}::uuid, ${DRV_B}::uuid)`;
    for (const d of [DRV_A, DRV_B]) {
      await deps.redis.del(driverStateKey(d), `drv:device:${d}`, `drv:offer-cooldown:${d}`);
      await deps.redis.zrem(geoOnlineKey("tas"), d);
      await deps.redis.zrem(geoAvailKey("tas", "econom"), d);
      await deps.redis.zrem(lastSeenKey("tas"), d);
    }
    await deps.redis.del(`rl:tb:quotes:${PASS_1}`, `rl:tb:quotes:${PASS_2}`);
  }

  async function putOnline(driverId: string, pos: { lat: number; lon: number }) {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/driver/shifts",
      headers: auth[driverId],
      payload: { location: { ...pos, accuracyM: 10, deviceTs: clock.now().toISOString() } },
    });
    expect(res.statusCode).toBe(201);
  }

  async function createOrder(
    passengerId: string,
    pickup: { lat: number; lon: number },
    dropoff: { lat: number; lon: number },
  ) {
    const qRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[passengerId],
      payload: { pickup, dropoff },
    });
    expect(qRes.statusCode).toBe(200);
    const quotes = CreateQuotesResponse.parse(qRes.json());
    const econom = quotes.options.find((o) => o.vehicleClass === "econom");

    const oRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...auth[passengerId], "idempotency-key": newId() },
      payload: { quoteId: econom?.quoteId, paymentMethod: "cash" },
    });
    expect(oRes.statusCode).toBe(201);
    return CreateOrderResponse.parse(oRes.json()).order;
  }

  beforeAll(async () => {
    clock = new FixedClock(new Date("2026-12-21T11:00:00.000Z"));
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
    await clean();
  });

  afterAll(async () => {
    await clean();
    await deps.sql`delete from pricing.fare_quotes where user_id in (${PASS_1}::uuid, ${PASS_2}::uuid)`;
    await deps.sql`delete from identity.vehicles where id in (${VEH_A}::uuid, ${VEH_B}::uuid)`;
    await deps.sql`delete from identity.driver_profiles where user_id in (${DRV_A}::uuid, ${DRV_B}::uuid)`;
    await deps.sql`delete from identity.users where id in (${PASS_1}::uuid, ${PASS_2}::uuid, ${DRV_A}::uuid, ${DRV_B}::uuid)`;
    await app?.close();
    await closeTestDeps(deps);
  });

  it("Батч-матчинг (Венгерский алгоритм): назначает 2 заказа × 2 водителя, totalCostS <= greedyCostS, пишет dispatch.batches", async () => {
    await putOnline(DRV_A, DRV_A_POS);
    await putOnline(DRV_B, DRV_B_POS);

    await createOrder(PASS_1, PICKUP_1, DROPOFF_SOUTH);
    await createOrder(PASS_2, PICKUP_2, DROPOFF_NORTH);

    const runRes = await app.inject({
      method: "POST",
      url: "/api/v1/dev/dispatch/batch/run",
      payload: { area: "tas" },
    });
    expect(runRes.statusCode).toBe(200);
    const batch = DispatchBatchSummaryDto.parse(runRes.json().batch);
    expect(batch.solver).toBe("hungarian");
    expect(batch.matchedCount).toBe(2);
    expect(batch.totalCostS).toBeLessThanOrEqual(batch.greedyCostS ?? Number.POSITIVE_INFINITY);

    const detailRes = await app.inject({
      method: "GET",
      url: `/api/v1/admin/dispatch/batches/${batch.id}`,
      headers: auth[ADMIN],
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = DispatchBatchDetailResponse.parse(detailRes.json());
    expect(detail.matches).toHaveLength(2);

    const inv = InvariantsReportResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/dev/invariants" })).json(),
    );
    expect(inv.ok).toBe(true);
  });

  it("Фильтр «Домой»: пропускает попутный заказ, отсеивает встречный и соблюдает лимит 2 раза в сутки", async () => {
    await putOnline(DRV_A, DRV_A_POS);

    // Водитель едет домой на Юг (Яккасарай)
    const d1 = await app.inject({
      method: "PUT",
      url: "/api/v1/driver/destination",
      headers: auth[DRV_A],
      payload: DROPOFF_SOUTH,
    });
    expect(d1.statusCode).toBe(200);
    expect(DriverDestinationDto.parse(d1.json()).usesLeftToday).toBe(1);

    // Заказ на Север (в обратную сторону) → батч НЕ назначает водителя A
    await createOrder(PASS_1, PICKUP_1, DROPOFF_NORTH);
    const rNorth = await app.inject({
      method: "POST",
      url: "/api/v1/dev/dispatch/batch/run",
      payload: { area: "tas" },
    });
    expect(rNorth.json().batch.matchedCount).toBe(0);

    // Заказ на Юг (к дому) → батч сразу назначает водителя A!
    await createOrder(PASS_2, PICKUP_1, DROPOFF_SOUTH);
    const rSouth = await app.inject({
      method: "POST",
      url: "/api/v1/dev/dispatch/batch/run",
      payload: { area: "tas" },
    });
    expect(rSouth.json().batch.matchedCount).toBe(1);

    // 2-е включение проходит, 3-е в те же сутки → 409 DESTINATION_LIMIT_REACHED
    const d2 = await app.inject({
      method: "PUT",
      url: "/api/v1/driver/destination",
      headers: auth[DRV_A],
      payload: DROPOFF_SOUTH,
    });
    expect(d2.statusCode).toBe(200);
    const d3 = await app.inject({
      method: "PUT",
      url: "/api/v1/driver/destination",
      headers: auth[DRV_A],
      payload: DROPOFF_SOUTH,
    });
    expect(d3.statusCode).toBe(409);
  });
});
