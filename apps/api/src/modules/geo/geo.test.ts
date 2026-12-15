import { ErrorEnvelope, MapConfig, ResolveResponse, ServiceAreaCollection } from "@taxi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { buildApp, closeTestDeps, createTestDeps } from "../../test/helpers";
import { SERVICE_AREAS_CACHE_KEY } from "./service-areas.service";

// Нужны миграции и сиды: npm run db:reset
describe("geo: зоны обслуживания и карта", () => {
  let deps: AppDeps;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    deps = await createTestDeps();
    app = await buildApp(deps);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeTestDeps(deps);
  });

  it("GET /service-areas → GeoJSON с Ташкентом, координаты [lon, lat]", async () => {
    await deps.redis.del(SERVICE_AREAS_CACHE_KEY);
    const res = await app.inject({ method: "GET", url: "/api/v1/geo/service-areas" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-cache"]).toBe("miss");
    const body = ServiceAreaCollection.parse(res.json());
    const tas = body.features.find((f) => f.properties.code === "tas");
    expect(tas?.properties.timezone).toBe("Asia/Tashkent");
    expect(tas?.properties.currency).toBe("UZS");
    const [lon, lat] = tas?.geometry.coordinates[0]?.[0]?.[0] ?? [];
    expect(lon).toBeGreaterThan(69); // долгота Ташкента ~69.3 — первая
    expect(lat).toBeGreaterThan(41); // широта ~41.3 — вторая
    expect(lat).toBeLessThan(42);
  });

  it("cache-aside: второй запрос берётся из Redis, ключ живёт с TTL", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/geo/service-areas" });
    expect(res.headers["x-cache"]).toBe("hit");
    const ttl = await deps.redis.ttl(SERVICE_AREAS_CACHE_KEY);
    expect(ttl).toBeGreaterThan(3500);
  });

  it("ETag: повторный запрос с If-None-Match → 304 без тела", async () => {
    const first = await app.inject({ method: "GET", url: "/api/v1/geo/service-areas" });
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    const second = await app.inject({
      method: "GET",
      url: "/api/v1/geo/service-areas",
      headers: { "if-none-match": etag },
    });
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe("");
  });

  it("resolve: сквер Амира Темура внутри зоны", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/geo/service-areas/resolve?lat=41.3111&lon=69.2797" });
    const body = ResolveResponse.parse(res.json());
    expect(body.inside).toBe(true);
    if (body.inside) expect(body.serviceArea.code).toBe("tas");
  });

  it("resolve: Самарканд снаружи, расстояние до границы зоны ~257 км в МЕТРАХ (geography)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/geo/service-areas/resolve?lat=39.6542&lon=66.9597" });
    const body = ResolveResponse.parse(res.json());
    expect(body.inside).toBe(false);
    if (!body.inside) {
      expect(body.nearest?.code).toBe("tas");
      expect(body.nearest?.distanceM).toBeGreaterThan(230_000);
      expect(body.nearest?.distanceM).toBeLessThan(290_000);
    }
  });

  it("resolve: перепутанные lat/lon (Ташкент → Баренцево море) — снаружи; так выглядит самый частый гео-баг", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/geo/service-areas/resolve?lat=69.2797&lon=41.3111" });
    expect(ResolveResponse.parse(res.json()).inside).toBe(false);
  });

  it("resolve: широта 137 → 400 VALIDATION_FAILED", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/geo/service-areas/resolve?lat=137&lon=37" });
    expect(res.statusCode).toBe(400);
    expect(ErrorEnvelope.parse(res.json()).error.code).toBe("VALIDATION_FAILED");
  });

  it("config/map: источник тайлов переключается фича-флагом tiles.mode", async () => {
    const original = await deps.sql`select enabled, payload from ops.feature_flags where key = 'tiles.mode'`;
    try {
      await deps.sql`update ops.feature_flags set enabled = true, payload = '{"mode":"pmtiles"}' where key = 'tiles.mode'`;
      const pm = MapConfig.parse((await app.inject({ method: "GET", url: "/api/v1/config/map" })).json());
      expect(pm.tiles.mode).toBe("pmtiles");
      expect(pm.styles.light).toContain("/styles/taxi-light.json");
      expect(pm.tiles.pmtilesUrl).toMatch(/\/tiles\/tas\.pmtiles$/); // имя архива = код зоны (SERVICE_AREA)

      await deps.sql`update ops.feature_flags set enabled = false where key = 'tiles.mode'`;
      const ofm = MapConfig.parse((await app.inject({ method: "GET", url: "/api/v1/config/map" })).json());
      expect(ofm.tiles.mode).toBe("openfreemap");
      expect(ofm.rewriteLabelsTo).toBe("ru");
    } finally {
      const row = original[0];
      if (row) {
        await deps.sql`update ops.feature_flags set enabled = ${row.enabled}, payload = ${deps.sql.json(row.payload)} where key = 'tiles.mode'`;
      }
    }
  });
});
