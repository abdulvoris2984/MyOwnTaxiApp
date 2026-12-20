import {
  CreateQuotesResponse,
  DevSimulatePricingResponse,
  DevTableResponse,
  ErrorEnvelope,
  PublicTariffList,
  QuoteStatusResponse,
  RouteResponse,
  SnapResponse,
} from "@taxi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import { bearersFor, buildApp, closeTestDeps, createTestDeps, scanAll } from "../../test/helpers";
import { RoutingService } from "../routing";

const PASSENGER_1 = "019ac000-0000-7000-8000-000000000101";
const PASSENGER_2 = "019ac000-0000-7000-8000-000000000102";

const AMIR_TEMUR = { lat: 41.3111, lon: 69.2797 };
const CHORSU = { lat: 41.3266, lon: 69.2367 };
const TASHKENT_AIRPORT = { lat: 41.2579, lon: 69.2812 };
const SAMARKAND = { lat: 39.6542, lon: 66.9597 };

describe("Фаза 3: живой OSRM по Ташкенту, версионированные тарифы и жизненный цикл quote", () => {
  let deps: AppDeps;
  let clock: FixedClock;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: Record<string, { authorization: string }> = {};

  beforeAll(async () => {
    // Вторник 04:00 UTC = 09:00 по Ташкенту (утренний час пик 1.35)
    clock = new FixedClock(new Date("2026-12-15T04:00:00.000Z"));
    deps = await createTestDeps({ clock });
    deps.routing = new RoutingService(deps);
    app = await buildApp(deps);
    await app.ready();
    auth = await bearersFor(app, [PASSENGER_1, PASSENGER_2]);
    await deps.redis.del(`rl:tb:quotes:${PASSENGER_1}`, `rl:tb:quotes:${PASSENGER_2}`);
  });

  afterAll(async () => {
    await deps.sql`
      delete from pricing.fare_quotes fq
      where fq.user_id in (${PASSENGER_1}::uuid, ${PASSENGER_2}::uuid)
        and not exists (select 1 from orders.orders o where o.quote_id = fq.id)
    `;
    await deps.sql`delete from pricing.tariffs where version > 1`;
    await deps.sql`update pricing.tariffs set valid_to = null where version = 1`;
    await app.close();
    await closeTestDeps(deps);
  });

  it("OSRM /snap: привязывает точку у сквера Амира Темура к дороге, а перепутанные lat/lon отклоняет с 422", async () => {
    const ok = await app.inject({
      method: "POST",
      url: "/api/v1/routing/snap",
      headers: auth[PASSENGER_1],
      payload: { point: AMIR_TEMUR, purpose: "pickup" },
    });
    expect(ok.statusCode).toBe(200);
    const snapped = SnapResponse.parse(ok.json());
    expect(snapped.distanceM).toBeLessThan(300);

    // Перепутали lat и lon (69.27, 41.31 — Баренцево море, за пределами графа Узбекистана) → 422 POINT_NOT_ROUTABLE
    const swapped = await app.inject({
      method: "POST",
      url: "/api/v1/routing/snap",
      headers: auth[PASSENGER_1],
      payload: { point: { lat: 69.2797, lon: 41.3111 }, purpose: "pickup" },
    });
    expect(swapped.statusCode).toBe(422);
    expect(ErrorEnvelope.parse(swapped.json()).error.code).toBe("POINT_NOT_ROUTABLE");
  });

  it("OSRM /route: строит маршрут с альтернативами в polyline6, различает A→B и B→A и инвалидирует кэш сменой версии графа", async () => {
    const oldKeys = await scanAll(deps.redis, "route:*");
    if (oldKeys.length > 0) await deps.redis.unlink(...oldKeys);

    const abRes = await app.inject({
      method: "POST",
      url: "/api/v1/routing/route",
      headers: auth[PASSENGER_1],
      payload: { pickup: AMIR_TEMUR, dropoff: CHORSU, alternatives: true, steps: true },
    });
    expect(abRes.statusCode).toBe(200);
    const ab = RouteResponse.parse(abRes.json());
    expect(ab.cached).toBe(false);
    expect(ab.approximate).toBe(false);
    expect(ab.routes.length).toBeGreaterThanOrEqual(1);
    expect(ab.routes[0]?.distanceM).toBeGreaterThan(4_000);
    expect(ab.routes[0]?.steps?.length ?? 0).toBeGreaterThan(2);

    // Повторный запрос берётся из Redis (cached: true)
    const abCached = RouteResponse.parse(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/routing/route",
          headers: auth[PASSENGER_1],
          payload: { pickup: AMIR_TEMUR, dropoff: CHORSU, alternatives: true, steps: true },
        })
      ).json(),
    );
    expect(abCached.cached).toBe(true);

    // Смена версии графа делает старый ключ невидимым (blue/green обновление без сброса всего Redis)
    const prevVer = ab.graphVersion;
    deps.routing?.setGraphVersionForTest(`${prevVer}-next`);
    try {
      const afterSwitch = RouteResponse.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/routing/route",
            headers: auth[PASSENGER_1],
            payload: { pickup: AMIR_TEMUR, dropoff: CHORSU, alternatives: true, steps: true },
          })
        ).json(),
      );
      expect(afterSwitch.cached).toBe(false);
    } finally {
      deps.routing?.setGraphVersionForTest(prevVer);
    }

    // Обратный маршрут B→A отличается от A→B из-за односторонних улиц и разворотов сквера
    const ba = RouteResponse.parse(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/routing/route",
          headers: auth[PASSENGER_1],
          payload: { pickup: CHORSU, dropoff: AMIR_TEMUR, alternatives: false, steps: false },
        })
      ).json(),
    );
    expect(ba.routes[0]?.polyline6).not.toBe(ab.routes[0]?.polyline6);
  });

  it("OSRM /table: считает матрицу времени подачи от 10 водителей к пассажиру и сходится с одиночными маршрутами", async () => {
    const drivers = Array.from({ length: 10 }, (_, i) => ({
      lat: 41.295 + i * 0.004,
      lon: 69.245 + (i % 4) * 0.012,
    }));

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/dev/routing/table",
      payload: {
        sources: drivers,
        destinations: [AMIR_TEMUR],
        compareWithIndividualRoutes: true,
      },
    });
    expect(res.statusCode).toBe(200);
    const table = DevTableResponse.parse(res.json());
    expect(table.durationsS).toHaveLength(10);
    for (let i = 0; i < 10; i++) {
      const fromMatrix = table.durationsS[i]?.[0] ?? null;
      const fromRoute = table.individualDurationsS?.[i] ?? null;
      expect(fromMatrix).not.toBeNull();
      if (fromMatrix !== null && fromRoute !== null) {
        expect(Math.abs(fromMatrix - fromRoute)).toBeLessThanOrEqual(5);
      }
    }
  });

  it("Exclusion constraint в PostgreSQL запрещает пересечение версий тарифа, а simulate видит будущую версию v2", async () => {
    const areaId = "019ac000-0000-7000-8000-000000000002";

    // Попытка вставить пересекающийся период для econom (действует с 2026-01-01 без конца) → ошибка БД 23P01
    await expect(
      deps.sql`
        insert into pricing.tariffs (
          id, service_area_id, vehicle_class, version, currency,
          base_fare_minor, per_km_minor, per_min_minor, min_fare_minor, rounding_step_minor,
          valid_from, valid_to
        )
        values (
          '019ac000-0000-7000-8000-000000000499',
          ${areaId}::uuid, 'econom', 99, 'UZS',
          900000, 200000, 50000, 1500000, 50000,
          '2026-06-01T00:00:00Z', null
        )
      `,
    ).rejects.toMatchObject({ code: "23P01" });

    // Закрываем v1 датой 2028-01-01 и открываем v2 ровно с 2028-01-01 (полуоткрытые интервалы '[)' стыкуются без пересечения!)
    await deps.sql`
      update pricing.tariffs
      set valid_to = '2028-01-01T00:00:00Z'
      where service_area_id = ${areaId}::uuid and vehicle_class = 'econom' and version = 1
    `;
    await deps.sql`
      insert into pricing.tariffs (
        id, service_area_id, vehicle_class, version, currency,
        base_fare_minor, per_km_minor, per_min_minor, min_fare_minor, rounding_step_minor,
        valid_from, valid_to
      )
      values (
        '019ac000-0000-7000-8000-000000000411',
        ${areaId}::uuid, 'econom', 2, 'UZS',
        800000, 250000, 60000, 1500000, 50000,
        '2028-01-01T00:00:00Z', null
      )
    `;

    try {
      const before2028 = DevSimulatePricingResponse.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/dev/pricing/simulate",
            payload: { distanceM: 6_000, durationS: 600, at: "2026-12-15T04:00:00.000Z" },
          })
        ).json(),
      );
      const after2028 = DevSimulatePricingResponse.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/dev/pricing/simulate",
            payload: { distanceM: 6_000, durationS: 600, at: "2028-02-01T04:00:00.000Z" },
          })
        ).json(),
      );

      const econV1 = before2028.options.find((o) => o.vehicleClass === "econom");
      const econV2 = after2028.options.find((o) => o.vehicleClass === "econom");
      expect(econV1?.tariffVersion).toBe(1);
      expect(econV2?.tariffVersion).toBe(2);
      expect(econV2?.priceMinor ?? 0).toBeGreaterThan(econV1?.priceMinor ?? 0);
    } finally {
      await deps.sql`delete from pricing.tariffs where version = 2`;
      await deps.sql`update pricing.tariffs set valid_to = null where version = 1`;
    }
  });

  it("POST /pricing/quotes: сохраняет группу quotes в БД и Redis (TTL ~300), считает доплату аэропорта, истекает через 5 мин и защищён от чужого доступа", async () => {
    // Подача в Самарканде (вне зоны Ташкента) → 422 PICKUP_OUTSIDE_SERVICE_AREA
    const outRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[PASSENGER_1],
      payload: { pickup: SAMARKAND, dropoff: AMIR_TEMUR },
    });
    expect(outRes.statusCode).toBe(422);
    expect(ErrorEnvelope.parse(outRes.json()).error.code).toBe("PICKUP_OUTSIDE_SERVICE_AREA");

    // Слишком близко (< 100 м) → 422 TOO_CLOSE
    const closeRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[PASSENGER_1],
      payload: { pickup: AMIR_TEMUR, dropoff: { lat: 41.3113, lon: 69.2798 } },
    });
    expect(closeRes.statusCode).toBe(422);
    expect(ErrorEnvelope.parse(closeRes.json()).error.code).toBe("TOO_CLOSE");

    // Поездка Сквер Амира Темура → Аэропорт Ташкент: должна появиться строка ZONE_SURCHARGE (+5 000 сум)
    const createdRes = await app.inject({
      method: "POST",
      url: "/api/v1/pricing/quotes",
      headers: auth[PASSENGER_1],
      payload: {
        pickup: { ...AMIR_TEMUR, title: "Сквер Амира Темура" },
        dropoff: { ...TASHKENT_AIRPORT, title: "Аэропорт Ташкент" },
        routeId: "r0",
      },
    });
    expect(createdRes.statusCode).toBe(200);
    const quotes = CreateQuotesResponse.parse(createdRes.json());
    expect(quotes.options).toHaveLength(4);

    const econom = quotes.options.find((o) => o.vehicleClass === "econom");
    expect(econom).toBeDefined();
    expect(econom?.currency).toBe("UZS");
    expect(econom?.orderable).toBe(true);
    expect(econom?.approximate).toBe(false);
    expect(econom?.breakdown.lines.some((l) => l.code === "ZONE_SURCHARGE" && l.amountMinor === 500_000)).toBe(true);

    const quoteId = econom?.quoteId ?? "";
    const ttl = await deps.redis.ttl(`quote:${quoteId}`);
    expect(ttl).toBeGreaterThan(280);

    // Статус active для владельца
    const activeStatus = QuoteStatusResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/pricing/quotes/${quoteId}`,
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(activeStatus.status).toBe("active");

    // Чужой пользователь получает 404 NOT_FOUND
    const foreign = await app.inject({
      method: "GET",
      url: `/api/v1/pricing/quotes/${quoteId}`,
      headers: auth[PASSENGER_2],
    });
    expect(foreign.statusCode).toBe(404);

    // Сдвигаем часы на 5 минут и 1 секунду → quote становится expired
    clock.advance(301_000);
    const expiredStatus = QuoteStatusResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/pricing/quotes/${quoteId}`,
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(expiredStatus.status).toBe("expired");
    expect(expiredStatus.orderable).toBe(false);
  });

  it("Деградация OSRM (circuit breaker open): выдаёт приблизительные quotes с approximate: true и orderable: false", async () => {
    await app.inject({ method: "POST", url: "/api/v1/dev/routing/force-open", payload: { durationMs: 30_000 } });
    try {
      // Точки, которых ещё нет в кэше маршрутов
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/pricing/quotes",
        headers: auth[PASSENGER_1],
        payload: {
          pickup: { lat: 41.3351, lon: 69.2862 },
          dropoff: { lat: 41.2814, lon: 69.2119 },
        },
      });
      expect(res.statusCode).toBe(200);
      const body = CreateQuotesResponse.parse(res.json());
      expect(body.options[0]?.approximate).toBe(true);
      expect(body.options[0]?.orderable).toBe(false);
      expect(body.route.warnings.length).toBeGreaterThan(0);
    } finally {
      await app.inject({ method: "POST", url: "/api/v1/dev/routing/reset" });
    }
  });

  it("Публичная карточка тарифов и OpenAPI: ни один маршрут API не принимает цену от клиента", async () => {
    const tariffsRes = await app.inject({ method: "GET", url: "/api/v1/pricing/tariffs?serviceArea=tas" });
    expect(tariffsRes.statusCode).toBe(200);
    const tariffs = PublicTariffList.parse(tariffsRes.json());
    expect(tariffs.currency).toBe("UZS");
    expect(tariffs.items).toHaveLength(4);
    expect(tariffs.zoneSurcharges.length).toBeGreaterThanOrEqual(2);

    const openApi = (await app.inject({ method: "GET", url: "/docs/json" })).json() as {
      paths: Record<string, Record<string, { requestBody?: unknown }>>;
    };
    for (const [path, methods] of Object.entries(openApi.paths)) {
      // Добровольные чаевые, заявка на выплату водителя и возврат админа (Фаза 10) легитимно принимают amountMinor
      if (path.endsWith("/tip") || path.endsWith("/payouts") || path.endsWith("/refund")) continue;
      for (const [, op] of Object.entries(methods)) {
        const serializedBody = JSON.stringify(op.requestBody ?? {});
        expect(serializedBody, `Маршрут ${path} не должен принимать цену от клиента`).not.toMatch(
          /"price"|"priceMinor"|"amountMinor"/,
        );
      }
    }
  });
});
