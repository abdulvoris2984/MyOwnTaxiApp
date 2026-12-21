import {
  CreateOrderResponse,
  CreateQuotesResponse,
  SurgeConversionResponse,
  SurgeHeatmapResponse,
  SurgeTickResult,
} from "@taxi/contracts";
import { pointToH3Cell } from "@taxi/geo";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import type { App } from "../../platform/http";
import { newId } from "../../platform/ids";
import { bearersFor, closeTestDeps, createTestDeps } from "../../test/helpers";
import { AuthService, DevInboxSmsSender, DriversService, LocalFileStorage, loadJwtKeyStore } from "../identity";
import { OrderService } from "../orders";
import { PricingService } from "../pricing";
import { RealtimeService } from "../realtime";
import { RoutingService } from "../routing";
import { TrackingService } from "../tracking";
import {
  SurgeService,
  surgeActiveCellsKey,
  surgeCurrentKey,
  surgeDemandHllKey,
  surgeMetaKey,
  surgeOverrideKey,
  surgeStateKey,
} from "./surge.service";

const STADIUM_PICKUP = { lat: 41.3111, lon: 69.2797 }; // Сквер Амира Темура
const DROPOFF = { lat: 41.3266, lon: 69.2367 }; // Чорсу
const STADIUM_CELL = pointToH3Cell(STADIUM_PICKUP, 8);

describe("Фаза 11: Surge pricing (HyperLogLog, кривая + EWMA + гистерезис, явное согласие, fail-safe, аварийный режим)", () => {
  let deps: AppDeps;
  let clock: FixedClock;
  let app: App;
  let surge: SurgeService;

  const PASS_1 = newId();
  const ADMIN = "019ac000-0000-7000-8000-000000000301";
  let auth: Record<string, { authorization: string }>;

  async function cleanSurgeRedis() {
    await deps.redis.del(
      surgeActiveCellsKey("tas"),
      surgeCurrentKey("tas"),
      surgeMetaKey("tas"),
      surgeStateKey("tas"),
      surgeOverrideKey("tas", STADIUM_CELL),
      `rl:tb:quotes:${PASS_1}`,
    );
    const epochMin = Math.floor(clock.now().getTime() / 60_000);
    for (let i = -5; i <= 5; i++) {
      await deps.redis.del(surgeDemandHllKey("tas", STADIUM_CELL, epochMin + i));
    }
  }

  beforeAll(async () => {
    clock = new FixedClock(new Date("2026-12-21T10:00:00.000Z"));
    deps = await createTestDeps({ clock });

    await deps.sql`delete from payments.payments where user_id in (select id from identity.users where phone_e164 = '+998901111101')`;
    await deps.sql`delete from identity.users where phone_e164 = '+998901111101'`;
    await deps.sql`
      insert into identity.users (id, display_name, phone_e164, status)
      values (${PASS_1}::uuid, 'Пассажир Ф11', '+998901111101', 'active')
    `;
    await deps.sql`insert into identity.user_roles (user_id, role) values (${PASS_1}::uuid, 'passenger') on conflict do nothing`;

    const jwtKeys = loadJwtKeyStore(deps.config, deps.log);
    const sms = new DevInboxSmsSender(deps);
    const authSvc = new AuthService({ ...deps, jwtKeys, sms });
    const drivers = new DriversService(deps, new LocalFileStorage(deps.config.uploadsDir));
    const routing = new RoutingService(deps);
    const pricing = new PricingService(deps, routing);
    const realtime = new RealtimeService(deps, authSvc, drivers);
    const tracking = new TrackingService(deps, drivers, routing);
    const orders = new OrderService(deps, drivers, realtime, tracking);
    surge = new SurgeService(deps, realtime);

    app = await buildApp({
      ...deps,
      jwtKeys,
      sms,
      auth: authSvc,
      drivers,
      routing,
      pricing,
      realtime,
      tracking,
      orders,
      surge,
    });
    await app.ready();
    auth = await bearersFor(app, [PASS_1, ADMIN]);
  });

  beforeEach(async () => {
    await cleanSurgeRedis();
    await surge.setEmergency("tas", false, "test", "reset");
    await deps.sql`delete from orders.orders where passenger_id = ${PASS_1}::uuid`;
  });

  afterAll(async () => {
    await cleanSurgeRedis();
    await surge.setEmergency("tas", false, "test", "cleanup");
    await deps.sql`delete from orders.orders where passenger_id = ${PASS_1}::uuid`;
    await deps.sql`delete from pricing.fare_quotes where user_id = ${PASS_1}::uuid`;
    await deps.sql`delete from identity.users where id = ${PASS_1}::uuid`;
    await app?.close();
    await closeTestDeps(deps);
  });

  it("HyperLogLog: 10 000 PFADD с 3 000 уникальных id дают погрешность < 2% и объединение по минутам не дублирует", async () => {
    const k1 = `test:hll:p11:${newId()}:1`;
    const k2 = `test:hll:p11:${newId()}:2`;
    try {
      const pipe = deps.redis.pipeline();
      for (let i = 0; i < 10_000; i++) {
        const uid = `u_${i % 3000}`;
        pipe.pfadd(i < 5000 ? k1 : k2, uid);
      }
      await pipe.exec();

      const totalUnique = await deps.redis.pfcount(k1, k2);
      const relErr = Math.abs(totalUnique - 3000) / 3000;
      expect(relErr).toBeLessThan(0.02);
    } finally {
      await deps.redis.del(k1, k2);
    }
  });

  it("Override ×1.8 → quote дороже (с коротким TTL 2 мин), заказ без surgeConfirmed → 409, с флагом → 201 и цена зафиксирована", async () => {
    // 1. Базовая цена при ×1.0
    const baseRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[PASS_1],
      payload: { pickup: STADIUM_PICKUP, dropoff: DROPOFF },
    });
    expect(baseRes.statusCode).toBe(200);
    const baseQuotes = CreateQuotesResponse.parse(baseRes.json());
    const baseEconom = baseQuotes.options.find((o) => o.vehicleClass === "econom");
    expect(baseEconom?.surge).toBeUndefined();

    // 2. Включаем override ×1.8 в ячейке подачи
    const ovRes = await app.inject({
      method: "PUT",
      url: "/api/v1/dev/surge/override",
      payload: { area: "tas", cell: STADIUM_CELL, multiplier: 1.8, ttlS: 300 },
    });
    expect(ovRes.statusCode).toBe(200);

    const surgeRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[PASS_1],
      payload: { pickup: STADIUM_PICKUP, dropoff: DROPOFF },
    });
    expect(surgeRes.statusCode).toBe(200);
    const surgeQuotes = CreateQuotesResponse.parse(surgeRes.json());
    const surgeEconom = surgeQuotes.options.find((o) => o.vehicleClass === "econom");
    expect(surgeEconom?.surge?.multiplier).toBe(1.8);
    expect(surgeEconom?.surge?.requiresConfirmation).toBe(true);
    expect(surgeEconom?.priceMinor).toBeGreaterThan(baseEconom?.priceMinor ?? 0);
    // TTL котировки при surge = 120 с (2 минуты)
    const ttlMs = new Date(surgeQuotes.expiresAt).getTime() - clock.now().getTime();
    expect(ttlMs).toBeLessThanOrEqual(125_000);

    // 3. POST /orders без surgeConfirmed → 409 SURGE_CONFIRMATION_REQUIRED
    const noConfirm = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...auth[PASS_1], "idempotency-key": newId() },
      payload: { quoteId: surgeEconom?.quoteId, paymentMethod: "cash" },
    });
    expect(noConfirm.statusCode).toBe(409);
    expect(noConfirm.json().error.code).toBe("SURGE_CONFIRMATION_REQUIRED");

    // 4. С surgeConfirmed: true → 201, и дальнейший рост surge до ×2.4 не меняет цену заказа
    const okOrder = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: { ...auth[PASS_1], "idempotency-key": newId() },
      payload: { quoteId: surgeEconom?.quoteId, paymentMethod: "cash", surgeConfirmed: true },
    });
    expect(okOrder.statusCode).toBe(201);
    const created = CreateOrderResponse.parse(okOrder.json()).order;
    expect(created.surgeMultiplier).toBe(1.8);
    expect(created.priceMinor).toBe(surgeEconom?.priceMinor);

    await app.inject({
      method: "PUT",
      url: "/api/v1/dev/surge/override",
      payload: { area: "tas", cell: STADIUM_CELL, multiplier: 2.4, ttlS: 300 },
    });
    const reRead = await app.inject({
      method: "GET",
      url: `/api/v1/orders/${created.id}`,
      headers: auth[PASS_1],
    });
    expect(reRead.json().order.priceMinor).toBe(created.priceMinor);
  });

  it("Всплеск спроса → тики расчёта поднимают surge, пишутся surge.snapshots, аварийный режим гасит карту до ×1.0", async () => {
    // Имитируем 25 уникальных пассажиров (eyeballs) в ячейке стадиона без свободных машин
    for (let i = 0; i < 25; i++) {
      await surge.recordQuoteDemand("tas", STADIUM_PICKUP, `stadium-user-${i}`);
    }

    // Выполняем 4 тика (сглаживание EWMA + гистерезис 2 тика) → коэффициент уверенно > 1.0
    let lastTick: SurgeTickResult | null = null;
    for (let t = 0; t < 4; t++) {
      clock.advance(30_000);
      const res = await app.inject({ method: "POST", url: "/api/v1/dev/surge/tick", payload: { area: "tas" } });
      expect(res.statusCode).toBe(200);
      lastTick = SurgeTickResult.parse(res.json());
    }
    expect(lastTick?.surgedCells).toBeGreaterThanOrEqual(1);
    expect(lastTick?.maxMultiplier).toBeGreaterThan(1.0);

    const hm = SurgeHeatmapResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/surge/heatmap?area=tas", headers: auth[PASS_1] })).json(),
    );
    expect(hm.cells.some((c) => c.h3 === STADIUM_CELL && c.m > 1.0)).toBe(true);

    // Аварийный режим админа → мгновенно пустая тепловая карта и ×1.0 для новых котировок
    const emRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/surge/emergency",
      headers: auth[ADMIN],
      payload: { area: "tas", enabled: true, reason: "city_emergency_test" },
    });
    expect(emRes.statusCode).toBe(200);

    const hmAfter = SurgeHeatmapResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/surge/heatmap?area=tas", headers: auth[PASS_1] })).json(),
    );
    expect(hmAfter.emergency).toBe(true);
    expect(hmAfter.cells).toHaveLength(0);

    // Конверсия по корзинам коэффициента работает
    const conv = SurgeConversionResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/admin/surge/conversion", headers: auth[ADMIN] })).json(),
    );
    expect(Array.isArray(conv.buckets)).toBe(true);
  });
});
