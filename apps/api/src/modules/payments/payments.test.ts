import {
  CreateOrderResponse,
  CreateQuotesResponse,
  DriverBalanceResponse,
  FinalFareResponse,
  FinanceInvariantsResponse,
  PayoutDto,
  RatingDto,
  ReceiptResponse,
  RefundDto,
  TipResponse,
  TrialBalanceResponse,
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
import { TripService } from "../trip";
import { signMockPspWebhook } from "./mock-psp";
import { PaymentsService } from "./payments.service";

const PICKUP = { lat: 41.3111, lon: 69.2797 };
const DROPOFF = { lat: 41.3266, lon: 69.2367 };

describe("Фаза 10: финальная цена, двойная запись (ledger), mock PSP вебхуки, промокоды, выплаты и рейтинги", () => {
  let deps: AppDeps;
  let clock: FixedClock;
  let app: App;
  let orders: OrderService;
  let payments: PaymentsService;

  const PASS_1 = newId();
  const PASS_2 = newId();
  const DRV_1 = newId();
  const VEH_1 = newId();
  const ADMIN = "019ac000-0000-7000-8000-000000000301";
  let auth: Record<string, { authorization: string }>;

  async function seedUsers() {
    for (const u of [
      { id: PASS_1, phone: "+998901111001", name: "Пассажир Ф10-1", roles: ["passenger"] },
      { id: PASS_2, phone: "+998901111002", name: "Пассажир Ф10-2", roles: ["passenger"] },
      { id: DRV_1, phone: "+998901111011", name: "Водитель Ф10", roles: ["driver"] },
    ]) {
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
      values (${DRV_1}::uuid, 'approved', 'Санжар', 'Финансов', '1010', '2030-12-31', ${ADMIN}::uuid, now(), 3, now(), now())
    `;
    await deps.sql`
      insert into identity.vehicles (id, driver_id, make, model, color, year, plate_normalized, plate_display, seats, vehicle_class, status, is_current, created_at, updated_at)
      values (${VEH_1}::uuid, ${DRV_1}::uuid, 'Chevrolet', 'Tracker', 'Белый', 2024, '01F101FF', '01 F 101 FF', 4, 'econom', 'active', true, now(), now())
    `;
  }

  async function cleanOrders() {
    await deps.sql`delete from dispatch.blocked_pairs where passenger_id in (${PASS_1}::uuid, ${PASS_2}::uuid) or driver_id = ${DRV_1}::uuid`;
    await deps.sql`delete from orders.ratings where rater_id in (${PASS_1}::uuid, ${PASS_2}::uuid, ${DRV_1}::uuid)`;
    await deps.sql`delete from pricing.promo_redemptions where user_id in (${PASS_1}::uuid, ${PASS_2}::uuid)`;
    await deps.sql`delete from pricing.promo_codes where code like 'RACE10_%'`;
    await deps.sql`delete from payments.refunds where order_id in (select id from orders.orders where passenger_id in (${PASS_1}::uuid, ${PASS_2}::uuid))`;
    await deps.sql`delete from payments.payments where user_id in (${PASS_1}::uuid, ${PASS_2}::uuid)`;
    await deps.sql`delete from payments.payouts where driver_id = ${DRV_1}::uuid`;
    await deps.sql`delete from orders.orders where passenger_id in (${PASS_1}::uuid, ${PASS_2}::uuid) or driver_id = ${DRV_1}::uuid`;
    await deps.sql`delete from tracking.driver_shifts where driver_id = ${DRV_1}::uuid`;
    await deps.redis.del(
      driverStateKey(DRV_1),
      `drv:device:${DRV_1}`,
      `rl:tb:quotes:${PASS_1}`,
      `rl:tb:quotes:${PASS_2}`,
    );
    await deps.redis.zrem(geoOnlineKey("tas"), DRV_1);
    await deps.redis.zrem(geoAvailKey("tas", "econom"), DRV_1);
    await deps.redis.zrem(lastSeenKey("tas"), DRV_1);
  }

  async function completeTripOrder(passengerId: string, paymentMethod: "card" | "cash") {
    const qRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[passengerId],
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
      headers: { ...auth[passengerId], "idempotency-key": newId() },
      payload: { quoteId: econom?.quoteId, paymentMethod },
    });
    expect(oRes.statusCode).toBe(201);
    const created = CreateOrderResponse.parse(oRes.json()).order;
    orders.outbox.resume();

    await orders.assignDriver(created.id, DRV_1);
    const rArr = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${created.id}/arrive`,
      headers: auth[DRV_1],
      payload: { location: PICKUP },
    });
    expect(rArr.statusCode).toBe(200);
    clock.advance(240_000); // 4 мин → 60 с платного ожидания
    const rStart = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${created.id}/start`,
      headers: auth[DRV_1],
      payload: {},
    });
    expect(rStart.statusCode).toBe(200);
    clock.advance(600_000);
    const rComp = await app.inject({
      method: "POST",
      url: `/api/v1/driver/orders/${created.id}/complete`,
      headers: auth[DRV_1],
      payload: { location: DROPOFF },
    });
    expect(rComp.statusCode).toBe(200);
    return rComp.json().order;
  }

  beforeAll(async () => {
    clock = new FixedClock(new Date("2026-12-20T14:00:00.000Z"));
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
    const trip = new TripService(deps, orders, routing, realtime, tracking);
    payments = new PaymentsService(deps, orders, realtime);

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
      payments,
    });
    await app.ready();
    auth = await bearersFor(app, [PASS_1, PASS_2, DRV_1, ADMIN]);
  });

  beforeEach(async () => {
    await cleanOrders();
  });

  afterAll(async () => {
    await cleanOrders();
    await deps.sql`delete from pricing.fare_quotes where user_id in (${PASS_1}::uuid, ${PASS_2}::uuid)`;
    await deps.sql`delete from payments.payment_methods where user_id in (${PASS_1}::uuid, ${PASS_2}::uuid)`;
    await deps.sql`delete from identity.rating_aggregates where user_id in (${PASS_1}::uuid, ${PASS_2}::uuid, ${DRV_1}::uuid)`;
    await deps.sql`delete from identity.vehicles where id = ${VEH_1}::uuid`;
    await deps.sql`delete from identity.driver_profiles where user_id = ${DRV_1}::uuid`;
    await deps.sql`delete from identity.users where id in (${PASS_1}::uuid, ${PASS_2}::uuid, ${DRV_1}::uuid)`;
    await app?.close();
    await closeTestDeps(deps);
  });

  it("PostgreSQL триггеры ledger: несбалансированная проводка откатывается, а UPDATE/DELETE существующего posting запрещён", async () => {
    const entryId = newId();
    const [acc] = await deps.sql<Array<{ id: string }>>`select id from ledger.accounts where code = 'psp_clearing:UZS'`;
    expect(acc).toBeDefined();

    // 1. Попытка закоммитить 1 ненулевой posting (сумма != 0) → откат deferred constraint trigger
    await expect(
      deps.sql.begin(async (tx) => {
        await tx`
          insert into ledger.entries (id, kind, idempotency_key, description)
          values (${entryId}::uuid, 'ride_capture', ${`unbal:${entryId}`}, 'test')
        `;
        await tx`
          insert into ledger.postings (entry_id, account_id, amount_minor, currency)
          values (${entryId}::uuid, ${acc?.id ?? ""}::uuid, 1000, 'UZS')
        `;
      }),
    ).rejects.toThrow(/LEDGER_UNBALANCED/);

    // 2. Создаём сбалансированную проводку, затем пытаемся изменить/удалить posting → LEDGER_IMMUTABLE
    const okEntry = await payments.ledger.postEntry({
      kind: "ride_capture",
      idempotencyKey: `immut:${newId()}`,
      description: "immutability test",
      now: clock.now(),
      postings: [
        {
          accountCode: "psp_clearing:UZS",
          accountType: "asset",
          ownerType: "platform",
          ownerId: null,
          amountMinor: 1000n,
          currency: "UZS",
        },
        {
          accountCode: "platform_commission:UZS",
          accountType: "revenue",
          ownerType: "platform",
          ownerId: null,
          amountMinor: -1000n,
          currency: "UZS",
        },
      ],
    });
    await expect(
      deps.sql`update ledger.postings set amount_minor = 2000 where entry_id = ${okEntry.entryId}::uuid`,
    ).rejects.toThrow(/LEDGER_IMMUTABLE/);
    await expect(deps.sql`delete from ledger.postings where entry_id = ${okEntry.entryId}::uuid`).rejects.toThrow(
      /LEDGER_IMMUTABLE/,
    );
  });

  it("Карта: завершение → финальная цена с ожиданием, сквозной чек, чаевые, выплата, возврат (driver) и оборотка = 0", async () => {
    // Добавляем успешную карту ...1111
    const cardRes = await app.inject({
      method: "POST",
      url: "/api/v1/payments/methods",
      headers: auth[PASS_1],
      payload: { brand: "visa", last4: "1111" },
    });
    expect(cardRes.statusCode).toBe(201);

    const completed = await completeTripOrder(PASS_1, "card");

    // 1. Финальная цена включает платное ожидание (60 с → +70 000 тийинов = +700 сум)
    const fare = FinalFareResponse.parse(
      (await app.inject({ method: "GET", url: `/api/v1/orders/${completed.id}/fare`, headers: auth[PASS_1] })).json(),
    );
    expect(fare.finalMinor).toBeGreaterThan(fare.upfrontMinor);
    expect(fare.lines.some((l) => l.code === "WAITING")).toBe(true);
    expect(fare.lines.reduce((s, l) => s + l.amountMinor, 0)).toBe(fare.finalMinor);

    // 2. Сквозной чек (формат YYYY-000001)
    const receipt = ReceiptResponse.parse(
      (
        await app.inject({ method: "GET", url: `/api/v1/orders/${completed.id}/receipt`, headers: auth[PASS_1] })
      ).json(),
    );
    expect(receipt.number).toMatch(/^2026-\d{6}$/);
    expect(receipt.totalMinor).toBe(fare.finalMinor);

    // 3. Чаевые 5 000 сум (500 000 тийинов) — 100% в баланс водителя + идемпотентный повтор
    const tipKey = newId();
    const t1 = TipResponse.parse(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/orders/${completed.id}/tip`,
          headers: { ...auth[PASS_1], "idempotency-key": tipKey },
          payload: { amountMinor: 500_000 },
        })
      ).json(),
    );
    const t2 = TipResponse.parse(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/orders/${completed.id}/tip`,
          headers: { ...auth[PASS_1], "idempotency-key": tipKey },
          payload: { amountMinor: 500_000 },
        })
      ).json(),
    );
    expect(t1.paymentId).toBe(t2.paymentId);

    // 4. Баланс водителя > 500 000 тийинов → выплата 500 000 тийинов (идемпотентна)
    const bal = DriverBalanceResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/driver/balance", headers: auth[DRV_1] })).json(),
    );
    expect(bal.availableToPayoutMinor).toBeGreaterThanOrEqual(500_000);

    const payoutKey = newId();
    const pRes = await app.inject({
      method: "POST",
      url: "/api/v1/driver/payouts",
      headers: { ...auth[DRV_1], "idempotency-key": payoutKey },
      payload: { amountMinor: 500_000 },
    });
    expect(pRes.statusCode).toBe(201);
    const payout = PayoutDto.parse(pRes.json());
    expect(payout.status).toBe("completed");

    // 5. Частичный возврат админом по вине водителя → сторнирующая проводка, оборотка по-прежнему 0
    const refRes = await app.inject({
      method: "POST",
      url: `/api/v1/admin/orders/${completed.id}/refund`,
      headers: auth[ADMIN],
      payload: { amountMinor: 200_000, fault: "driver", reason: "Водитель выбрал длинный путь" },
    });
    expect(refRes.statusCode).toBe(201);
    expect(RefundDto.parse(refRes.json()).status).toBe("succeeded");

    // 6. Оценка ≤ 2 → пересчёт байесовского рейтинга и блокировка пары в dispatch.blocked_pairs
    const ratRes = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${completed.id}/rating`,
      headers: auth[PASS_1],
      payload: { stars: 2, tags: ["detour"], comment: "Долго ехал" },
    });
    expect(ratRes.statusCode).toBe(201);
    const rat = RatingDto.parse(ratRes.json());
    expect(rat.pairBlocked).toBe(true);
    expect(rat.rateeNewBayesAvg).toBeLessThan(4.7);

    // Повторная оценка → 409 RATING_ALREADY_SUBMITTED
    const dupRat = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${completed.id}/rating`,
      headers: auth[PASS_1],
      payload: { stars: 5 },
    });
    expect(dupRat.statusCode).toBe(409);

    // 7. Оборотно-сальдовая ведомость строго = 0 и финансовые инварианты ok: true
    const tb = TrialBalanceResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/admin/ledger/trial-balance", headers: auth[ADMIN] })).json(),
    );
    expect(tb.balanced).toBe(true);
    expect(tb.totalMinor).toBe(0);

    const inv = FinanceInvariantsResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/dev/finance/invariants" })).json(),
    );
    expect(inv.ok).toBe(true);
  });

  it("Вебхук Mock PSP (HMAC, replay 300с, дедупликация event.id) и гонка последнего использования промокода", async () => {
    const secret = payments.getWebhookSecretForTest();
    const nowS = Math.floor(clock.now().getTime() / 1000);
    const bodyStr = JSON.stringify({
      id: `evt_${newId()}`,
      type: "payment_intent.captured",
      data: { paymentIntentId: "pi_nonexistent", status: "captured" },
    });

    // 1. Неверная подпись → 400
    const badSig = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/psp",
      headers: { "content-type": "application/json", "x-mock-psp-signature": `t=${nowS},v1=${"0".repeat(64)}` },
      payload: bodyStr,
    });
    expect(badSig.statusCode).toBe(400);

    // 2. Устаревший timestamp (> 300 с) → 400 (защита от replay)
    const oldSig = signMockPspWebhook(bodyStr, secret, nowS - 400);
    const replayRes = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/psp",
      headers: { "content-type": "application/json", "x-mock-psp-signature": oldSig },
      payload: bodyStr,
    });
    expect(replayRes.statusCode).toBe(400);

    // 3. Валидная подпись дважды → первый раз duplicate: false, второй раз duplicate: true
    const goodSig = signMockPspWebhook(bodyStr, secret, nowS);
    const ok1 = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/psp",
      headers: { "content-type": "application/json", "x-mock-psp-signature": goodSig },
      payload: bodyStr,
    });
    expect(ok1.statusCode).toBe(200);
    expect(ok1.json().duplicate).toBe(false);

    const ok2 = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/psp",
      headers: { "content-type": "application/json", "x-mock-psp-signature": goodSig },
      payload: bodyStr,
    });
    expect(ok2.statusCode).toBe(200);
    expect(ok2.json().duplicate).toBe(true);

    // 4. Гонка за последнее использование промокода (max_uses_total = 1) между 2 пассажирами → ровно 1 победит
    const raceCode = `RACE10_${newId().slice(0, 6).toUpperCase()}`;
    await deps.sql`
      insert into pricing.promo_codes (
        id, code, kind, value, min_fare_minor, valid_from, valid_to, max_uses_total, is_active
      )
      values (
        ${newId()}::uuid, ${raceCode}, 'fixed', 300000, 500000,
        '2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', 1, true
      )
    `;

    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/promos/redeem",
        headers: auth[PASS_1],
        payload: { code: raceCode, fareMinor: 1_500_000 },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/promos/redeem",
        headers: auth[PASS_2],
        payload: { code: raceCode, fareMinor: 1_500_000 },
      }),
    ]);

    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 409]);

    const inv = FinanceInvariantsResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/dev/finance/invariants" })).json(),
    );
    expect(inv.ok).toBe(true);
  });
});
