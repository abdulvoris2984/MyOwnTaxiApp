import {
  AutocompleteResponse,
  DevGeoProvidersResponse,
  ErrorEnvelope,
  RecentPlace,
  RecentPlaceList,
  ResolvedPlace,
  ReverseResponse,
  SavedPlace,
  SavedPlaceList,
} from "@taxi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import { bearersFor, buildApp, closeTestDeps, createTestDeps, scanAll } from "../../test/helpers";
import { GeocodingGateway } from "./geocoding.service";
import type { GeocodingProvider, ProviderCandidate } from "./providers/types";

const PASSENGER_1 = "019ac000-0000-7000-8000-000000000101";
const PASSENGER_2 = "019ac000-0000-7000-8000-000000000102";
const PASSENGER_3 = "019ac000-0000-7000-8000-000000000103";
// Bearer-заголовки пассажиров (Фаза 4: вместо X-Dev-User-Id — настоящие сессии через dev-вход)
let auth: Record<string, { authorization: string }> = {};

describe("Шлюз геокодинга (живой Photon по Узбекистану + места + безопасность)", () => {
  let deps: AppDeps;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    deps = await createTestDeps();
    app = await buildApp(deps);
    await app.ready();
    auth = await bearersFor(app, [PASSENGER_1, PASSENGER_2, PASSENGER_3]);
    await deps.sql`delete from geo.saved_places where user_id in (${PASSENGER_1}::uuid, ${PASSENGER_2}::uuid)`;
    await deps.sql`delete from geo.recent_places where user_id in (${PASSENGER_1}::uuid, ${PASSENGER_2}::uuid)`;
    await deps.sql`delete from geo.search_feedback where user_id in (${PASSENGER_1}::uuid, ${PASSENGER_2}::uuid)`;
    await deps.redis.del(`rl:tb:geo-ac:${PASSENGER_1}`, `rl:tb:geo-ac:${PASSENGER_2}`, `rl:tb:geo-rev:${PASSENGER_1}`);
  });

  afterAll(async () => {
    await deps.sql`delete from geo.saved_places where user_id in (${PASSENGER_1}::uuid, ${PASSENGER_2}::uuid)`;
    await deps.sql`delete from geo.recent_places where user_id in (${PASSENGER_1}::uuid, ${PASSENGER_2}::uuid)`;
    await deps.sql`delete from geo.search_feedback where user_id in (${PASSENGER_1}::uuid, ${PASSENGER_2}::uuid)`;
    await app.close();
    await closeTestDeps(deps);
  });

  it("требует Bearer-токен (без него → 401 TOKEN_MISSING; старый dev-заголовок больше не работает)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/geo/autocomplete?q=Амира Темура" });
    expect(res.statusCode).toBe(401);
    expect(ErrorEnvelope.parse(res.json()).error.code).toBe("TOKEN_MISSING");
    const legacy = await app.inject({
      method: "GET",
      url: "/api/v1/geo/autocomplete?q=Амира Темура",
      headers: { ["x-dev-" + "user-id"]: PASSENGER_1 },
    });
    expect(legacy.statusCode).toBe(401);
  });

  it("живой Photon: находит улицы Ташкента, кэширует в Redis (TTL ~86400) и отдаёт cached: true на повторе", async () => {
    await app.inject({ method: "POST", url: "/api/v1/dev/geo/cache/flush" });

    const first = await app.inject({
      method: "GET",
      url: "/api/v1/geo/autocomplete?q=Амира%20Темура%204&lat=41.3111&lon=69.2797&lang=ru",
      headers: auth[PASSENGER_1],
    });
    expect(first.statusCode).toBe(200);
    const body1 = AutocompleteResponse.parse(first.json());
    expect(body1.cached).toBe(false);
    expect(body1.provider).toBe("photon");
    expect(body1.items.length).toBeGreaterThan(0);
    expect(body1.items[0]?.inServiceArea).toBe(true);

    // Проверяем ключ geo:ac:* и его TTL ≈ 86400 с в Redis
    const keys = await scanAll(deps.redis, "geo:ac:*");
    expect(keys.length).toBeGreaterThan(0);
    const ttl = await deps.redis.ttl(keys[0] ?? "");
    expect(ttl).toBeGreaterThan(86_000);

    // Второй такой же запрос берётся из Redis
    const second = await app.inject({
      method: "GET",
      url: "/api/v1/geo/autocomplete?q=Амира%20Темура%204&lat=41.3111&lon=69.2797&lang=ru",
      headers: auth[PASSENGER_1],
    });
    const body2 = AutocompleteResponse.parse(second.json());
    expect(body2.cached).toBe(true);

    // /places/resolve по одному id создаёт/обновляет запись в geo.places
    const topId = body1.items[0]?.id;
    expect(topId).toBeDefined();
    const resolved = await app.inject({
      method: "POST",
      url: "/api/v1/geo/places/resolve",
      headers: auth[PASSENGER_1],
      payload: { id: topId },
    });
    expect(resolved.statusCode).toBe(200);
    expect(ResolvedPlace.parse(resolved.json()).inServiceArea).toBe(true);
  });

  it("location bias: один и тот же запрос «Навои» из Ташкента и из Самарканда даёт разные первые подсказки", async () => {
    const fromTashkent = AutocompleteResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/autocomplete?q=Навои&lat=41.3204&lon=69.2546&lang=ru",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    const fromSamarkand = AutocompleteResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/autocomplete?q=Навои&lat=39.6542&lon=66.9597&lang=ru",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );

    expect(fromTashkent.items[0]?.inServiceArea).toBe(true);
    expect(fromTashkent.items[0]?.id).not.toBe(fromSamarkand.items[0]?.id);
  });

  it("reverse под пином: возвращает адрес у сквера Амира Темура и попадает в кэш ячейки H3 r12 при мелком сдвиге", async () => {
    await app.inject({ method: "POST", url: "/api/v1/dev/geo/cache/flush" });

    const r1 = ReverseResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/reverse?lat=41.311100&lon=69.279700&lang=ru",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(r1.cached).toBe(false);
    expect(r1.item).not.toBeNull();
    expect(r1.item?.inServiceArea).toBe(true);

    // Сдвиг пина на ~1 м внутри той же гексагональной ячейки H3 r12 → попадание в кэш
    const r2 = ReverseResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/reverse?lat=41.311105&lon=69.279705&lang=ru",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(r2.cached).toBe(true);
    expect(r2.item?.id).toBe(r1.item?.id);
  });

  it("сохранённые места: «Дом» единственен (второй → 409), чужой DELETE → 404, метка с XSS хранится как чистый текст", async () => {
    const createHome = await app.inject({
      method: "POST",
      url: "/api/v1/me/places/saved",
      headers: auth[PASSENGER_1],
      payload: {
        kind: "home",
        title: "Проспект Амира Темура, 15",
        subtitle: "Ташкент, Юнусабадский район",
        location: { lat: 41.3125, lon: 69.2795 },
        entrance: "2",
        driverComment: "Шлагбаум со стороны двора",
      },
    });
    expect(createHome.statusCode).toBe(201);
    const home = SavedPlace.parse(createHome.json());

    // Повторный «Дом» у того же пользователя → 409 SAVED_PLACE_KIND_TAKEN (частичный уникальный индекс)
    const duplicateHome = await app.inject({
      method: "POST",
      url: "/api/v1/me/places/saved",
      headers: auth[PASSENGER_1],
      payload: {
        kind: "home",
        title: "Другой дом",
        location: { lat: 41.31, lon: 69.28 },
      },
    });
    expect(duplicateHome.statusCode).toBe(409);
    expect(ErrorEnvelope.parse(duplicateHome.json()).error.code).toBe("SAVED_PLACE_KIND_TAKEN");

    // Попытка другого пользователя удалить чужой «Дом» → 404 (не 403!)
    const foreignDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/me/places/saved/${home.id}`,
      headers: auth[PASSENGER_2],
    });
    expect(foreignDelete.statusCode).toBe(404);

    // XSS-строка в избранном сохраняется и отдаётся как обычный текст в JSON
    const xssLabel = "<img src=x onerror=alert(1)>";
    const favRes = await app.inject({
      method: "POST",
      url: "/api/v1/me/places/saved",
      headers: auth[PASSENGER_1],
      payload: {
        kind: "favorite",
        label: xssLabel,
        title: "Аэропорт Ташкент",
        location: { lat: 41.2579, lon: 69.2812 },
      },
    });
    expect(favRes.statusCode).toBe(201);
    expect(SavedPlace.parse(favRes.json()).label).toBe(xssLabel);

    const list = SavedPlaceList.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/me/places/saved",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(list.items).toHaveLength(2);
  });

  it("недавние места и search-feedback: 3 подтверждения одного адреса → useCount = 3, MRR считается точно", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/me/places/recent",
        headers: auth[PASSENGER_1],
        payload: {
          role: "dropoff",
          placeKey: "osm:N:chorsu",
          title: "Базар Чорсу",
          subtitle: "Ташкент, Шайхантахурский район",
          location: { lat: 41.3266, lon: 69.2367 },
        },
      });
      expect(res.statusCode).toBe(200);
      if (i === 2) expect(RecentPlace.parse(res.json()).useCount).toBe(3);
    }

    const recentList = RecentPlaceList.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/me/places/recent?role=dropoff",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(recentList.items).toHaveLength(1);
    expect(recentList.items[0]?.useCount).toBe(3);

    // Две сессии поиска: одна выбрала 1-ю позицию (1/1 = 1), вторая — 2-ю (1/2 = 0.5) → MRR = 0.75
    await deps.sql`delete from geo.search_feedback`;
    for (const rank of [1, 2]) {
      const fb = await app.inject({
        method: "POST",
        url: "/api/v1/geo/search-feedback",
        headers: auth[PASSENGER_1],
        payload: {
          sessionId: "019ac000-0000-7000-8000-000000000888",
          queryNorm: "чорсу",
          provider: "photon",
          resultCount: 5,
          selectedRank: rank,
          latencyMs: 18,
        },
      });
      expect(fb.statusCode).toBe(204);
    }

    const status = DevGeoProvidersResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/dev/geo/providers" })).json(),
    );
    expect(status.searchQuality.totalSessions).toBe(2);
    expect(status.searchQuality.mrr).toBe(0.75);
  });
});

describe("Устойчивость шлюза: stampede, rate limit 429 и circuit breaker с откатом на запасной провайдер", () => {
  let deps: AppDeps;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let clock: FixedClock;
  let photonCalls = 0;
  let photonShouldFail = false;
  let nominatimCalls = 0;

  const sampleCandidate = (provider: "photon" | "nominatim"): ProviderCandidate => ({
    provider,
    providerRef: "osm:W:777",
    title: "Проспект Амира Темура, 108",
    subtitle: "Ташкент, Юнусабадский район",
    category: "house",
    precision: "house",
    address: { houseNumber: "108", street: "Проспект Амира Темура", city: "Ташкент", countryCode: "UZ" },
    location: { lat: 41.3385, lon: 69.2845 },
    bbox: null,
    providerRank: 0,
  });

  beforeAll(async () => {
    clock = new FixedClock(new Date("2026-12-15T12:00:00.000Z"));
    const baseDeps = await createTestDeps({ clock });

    const mockPhoton: GeocodingProvider = {
      name: "photon",
      enabled: true,
      baseUrl: "http://mock-photon:2322",
      async fetchRawAutocomplete() {
        return { type: "FeatureCollection", features: [] };
      },
      async autocomplete() {
        photonCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        if (photonShouldFail) throw new Error("Photon connection refused");
        return [sampleCandidate("photon")];
      },
      async reverse() {
        if (photonShouldFail) throw new Error("Photon connection refused");
        return sampleCandidate("photon");
      },
    };

    const mockNominatim: GeocodingProvider = {
      name: "nominatim",
      enabled: true,
      baseUrl: "http://mock-nominatim:8080",
      async fetchRawAutocomplete() {
        return [];
      },
      async autocomplete() {
        nominatimCalls += 1;
        return [sampleCandidate("nominatim")];
      },
      async reverse() {
        return sampleCandidate("nominatim");
      },
    };

    const geocoding = new GeocodingGateway(baseDeps, {
      photon: mockPhoton,
      nominatim: mockNominatim,
      failureThreshold: 2,
      cooldownMs: 15_000,
    });
    deps = { ...baseDeps, geocoding };
    app = await buildApp(deps);
    await app.ready();
    auth = await bearersFor(app, [PASSENGER_1, PASSENGER_2, PASSENGER_3]);
  });

  afterAll(async () => {
    await deps.redis.del(
      `rl:tb:geo-ac:${PASSENGER_1}`,
      `rl:tb:geo-ac:${PASSENGER_2}`,
      `rl:tb:geo-ac:${PASSENGER_3}`,
      "rl:tb:upstream:photon",
      "rl:tb:upstream:nominatim",
    );
    await app.close();
    await closeTestDeps(deps);
  });

  it("Stampede (Single-Flight): 8 параллельных промахов кэша делают ровно 1 вызов Photon", async () => {
    await app.inject({ method: "POST", url: "/api/v1/dev/geo/cache/flush" });
    await deps.redis.del(`rl:tb:geo-ac:${PASSENGER_1}`, `rl:tb:geo-ac:${PASSENGER_2}`);
    photonCalls = 0;

    // 4 запроса от первого пассажира и 4 от второго одновременно на холодный ключ
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        app.inject({
          method: "GET",
          url: "/api/v1/geo/autocomplete?q=Темура%20108&lat=41.3111&lon=69.2797",
          headers: auth[idx < 4 ? PASSENGER_1 : PASSENGER_2],
        }),
      ),
    );

    for (const r of responses) {
      expect(r.statusCode).toBe(200);
    }
    expect(photonCalls).toBe(1);
  });

  it("Rate limit: пачка запросов одного пользователя получает 429 с Retry-After, но другой пользователь проходит", async () => {
    await deps.redis.del(`rl:tb:geo-ac:${PASSENGER_3}`, `rl:tb:geo-ac:${PASSENGER_2}`);

    const burst = [];
    for (let i = 0; i < 12; i++) {
      burst.push(
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/autocomplete?q=Темура%20108&lat=41.3111&lon=69.2797",
          headers: auth[PASSENGER_3],
        }),
      );
    }

    const okCount = burst.filter((r) => r.statusCode === 200).length;
    const limited = burst.filter((r) => r.statusCode === 429);
    expect(okCount).toBe(10);
    expect(limited).toHaveLength(2);
    expect(limited[0]?.headers["retry-after"]).toBe("1");
    expect(ErrorEnvelope.parse(limited[0]?.json()).error.code).toBe("RATE_LIMITED");

    // В ту же миллисекунду другой пользователь спокойно получает ответ 200
    const otherUser = await app.inject({
      method: "GET",
      url: "/api/v1/geo/autocomplete?q=Темура%20108&lat=41.3111&lon=69.2797",
      headers: auth[PASSENGER_2],
    });
    expect(otherUser.statusCode).toBe(200);
  });

  it("Circuit Breaker: при падении Photon открывается, мгновенно отдаёт degraded-ответ от Nominatim и сам закрывается после cooldown", async () => {
    await app.inject({ method: "POST", url: "/api/v1/dev/geo/cache/flush" });
    await deps.redis.del(`rl:tb:geo-ac:${PASSENGER_1}`, "rl:tb:upstream:photon", "rl:tb:upstream:nominatim");
    photonShouldFail = true;
    photonCalls = 0;
    nominatimCalls = 0;

    // Первые 2 промаха пытаются вызвать Photon, падают (retry выключен или тоже падает → открывают breaker) и откатываются на Nominatim
    const r1 = AutocompleteResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/autocomplete?q=Уникальный%20запрос%201",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(r1.degraded).toBe(true);
    expect(r1.provider).toBe("nominatim");

    const r2 = AutocompleteResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/autocomplete?q=Уникальный%20запрос%202",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(r2.degraded).toBe(true);

    const statusOpen = DevGeoProvidersResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/dev/geo/providers" })).json(),
    );
    expect(statusOpen.photon.state).toBe("open");

    // Пока breaker открыт, Photon вообще не вызывается (photonCalls не растёт!)
    const callsWhileOpen = photonCalls;
    clock.advance(1_000);
    const r3 = AutocompleteResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/autocomplete?q=Уникальный%20запрос%203",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(r3.degraded).toBe(true);
    expect(photonCalls).toBe(callsWhileOpen);
    expect(nominatimCalls).toBe(3);

    // Починили Photon и подождали cooldown 15 с → half-open → пробный успех → closed!
    photonShouldFail = false;
    clock.advance(15_000);
    const recovered = AutocompleteResponse.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/geo/autocomplete?q=Уникальный%20запрос%204",
          headers: auth[PASSENGER_1],
        })
      ).json(),
    );
    expect(recovered.degraded).toBe(false);
    expect(recovered.provider).toBe("photon");

    const statusClosed = DevGeoProvidersResponse.parse(
      (await app.inject({ method: "GET", url: "/api/v1/dev/geo/providers" })).json(),
    );
    expect(statusClosed.photon.state).toBe("closed");
  });
});
