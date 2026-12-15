import { ErrorEnvelope, FeatureFlag, HealthLive, HealthReady, MetaResponse } from "@taxi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "./deps";
import { DomainError } from "./platform/errors";
import { createRedis } from "./platform/redis";
import { getRequestId } from "./platform/request-context";
import { buildApp, closeTestDeps, createTestDeps } from "./test/helpers";

// Интеграционные тесты: настоящие PostgreSQL и Redis из docker-compose (npm run infra:up)
describe("API (интеграция)", () => {
  let deps: AppDeps;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    deps = await createTestDeps();
    app = await buildApp(deps);
    // Тестовые маршруты: проверяем обработку ошибок и контекст запроса
    app.get("/__test/domain-error", async () => {
      throw new DomainError("ORDER_NOT_FOUND", "Заказ не найден", 404);
    });
    app.get("/__test/crash", async () => {
      throw new Error("секретная внутренняя деталь");
    });
    app.get("/__test/context", async () => {
      await new Promise((r) => setTimeout(r, 5)); // «глубоко» после await
      return { reqId: getRequestId() };
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeTestDeps(deps);
  });

  it("GET /health/live → 200, считает uptime по часам Clock", async () => {
    const res = await app.inject({ method: "GET", url: "/health/live" });
    expect(res.statusCode).toBe(200);
    const body = HealthLive.parse(res.json());
    expect(body.uptimeS).toBe(42); // FixedClock: старт + 42 с
  });

  it("GET /health/ready → 200, PostgreSQL с PostGIS и Redis в порядке", async () => {
    const res = await app.inject({ method: "GET", url: "/health/ready" });
    expect(res.statusCode).toBe(200);
    const body = HealthReady.parse(res.json());
    expect(body.status).toBe("ready");
    expect(body.checks.postgres.postgis).toMatch(/^3\./);
    expect(body.checks.redis.ok).toBe(true);
  });

  it("GET /api/v1/meta → версия, instanceId и время сервера", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/meta" });
    const body = MetaResponse.parse(res.json());
    expect(body.instanceId).toBe("api-test");
    expect(body.serverTime).toBe("2026-11-26T10:00:42.000Z");
  });

  it("x-request-id: валидный из запроса возвращается обратно", async () => {
    const res = await app.inject({ method: "GET", url: "/health/live", headers: { "x-request-id": "test-123" } });
    expect(res.headers["x-request-id"]).toBe("test-123");
  });

  it("x-request-id: мусорный заменяется сгенерированным UUIDv7", async () => {
    const res = await app.inject({ method: "GET", url: "/health/live", headers: { "x-request-id": "<script>" } });
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
  });

  it("AsyncLocalStorage: requestId доступен глубоко в коде без передачи параметром", async () => {
    const res = await app.inject({ method: "GET", url: "/__test/context", headers: { "x-request-id": "ctx-1" } });
    expect(res.json()).toEqual({ reqId: "ctx-1" });
  });

  it("DomainError → 4xx в едином конверте ошибки", async () => {
    const res = await app.inject({ method: "GET", url: "/__test/domain-error" });
    expect(res.statusCode).toBe(404);
    const body = ErrorEnvelope.parse(res.json());
    expect(body.error.code).toBe("ORDER_NOT_FOUND");
    expect(body.requestId).toBe(res.headers["x-request-id"]);
  });

  it("неожиданная ошибка → 500 без внутренних подробностей", async () => {
    const res = await app.inject({ method: "GET", url: "/__test/crash" });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("секретная");
    expect(ErrorEnvelope.parse(res.json()).error.code).toBe("INTERNAL_ERROR");
  });

  it("неизвестный маршрут → 404 NOT_FOUND", async () => {
    const res = await app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
    expect(ErrorEnvelope.parse(res.json()).error.code).toBe("NOT_FOUND");
  });

  it("невалидное тело → 400 VALIDATION_FAILED с деталями", async () => {
    const res = await app.inject({ method: "PUT", url: "/api/v1/dev/flags/test.flag", payload: { enabled: "да" } });
    expect(res.statusCode).toBe(400);
    const body = ErrorEnvelope.parse(res.json());
    expect(body.error.code).toBe("VALIDATION_FAILED");
    expect(body.error.details).toBeDefined();
  });

  it("фича-флаг: создать, переключить, удалить за собой", async () => {
    try {
      const created = await app.inject({
        method: "PUT",
        url: "/api/v1/dev/flags/test.flag",
        payload: { enabled: true, payload: { a: 1 }, description: "из теста" },
      });
      expect(created.statusCode).toBe(200);
      expect(FeatureFlag.parse(created.json())).toMatchObject({ enabled: true, payload: { a: 1 } });

      const toggled = await app.inject({
        method: "PUT",
        url: "/api/v1/dev/flags/test.flag",
        payload: { enabled: false },
      });
      // payload и description сохранились, поменялся только enabled
      expect(toggled.json()).toMatchObject({ enabled: false, payload: { a: 1 }, description: "из теста" });

      const list = await app.inject({ method: "GET", url: "/api/v1/dev/flags" });
      expect(list.json().items.some((f: { key: string }) => f.key === "test.flag")).toBe(true);
    } finally {
      await deps.sql`delete from ops.feature_flags where key = 'test.flag'`;
    }
  });

  it("неверный ключ флага → 400", async () => {
    const res = await app.inject({ method: "PUT", url: "/api/v1/dev/flags/Bad%20Key", payload: { enabled: true } });
    expect(res.statusCode).toBe(400);
  });

  it("CORS: браузер с сайта может делать PUT (предзапрос OPTIONS разрешает метод)", async () => {
    const res = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/dev/flags/surge.enabled",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "content-type,x-request-id",
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(String(res.headers["access-control-allow-methods"])).toContain("PUT");
  });

  it("CORS: чужой сайт не получает разрешения", async () => {
    const res = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/dev/flags/surge.enabled",
      headers: { origin: "https://evil.example", "access-control-request-method": "PUT" },
    });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("GET /docs отдаёт Swagger UI", async () => {
    const res = await app.inject({ method: "GET", url: "/docs/json" });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().paths)).toContain("/health/ready");
  });
});

describe("readiness при проблемах", () => {
  it("Redis недоступен → 503 not_ready, но liveness по-прежнему 200", async () => {
    const deadRedis = createRedis(
      { redisUrl: "redis://127.0.0.1:6399/0", instanceId: "dead" },
      (await createTestDeps()).log,
    );
    const deps = await createTestDeps({ redis: deadRedis });
    const app = await buildApp(deps);
    try {
      const ready = await app.inject({ method: "GET", url: "/health/ready" });
      expect(ready.statusCode).toBe(503);
      const body = HealthReady.parse(ready.json());
      expect(body.checks.redis.ok).toBe(false);
      expect(body.checks.postgres.ok).toBe(true);

      const live = await app.inject({ method: "GET", url: "/health/live" });
      expect(live.statusCode).toBe(200);
    } finally {
      await app.close();
      await closeTestDeps(deps);
    }
  });

  it("во время остановки readiness отвечает 503", async () => {
    const deps = await createTestDeps({ shutdown: { isShuttingDown: true } });
    const app = await buildApp(deps);
    try {
      const res = await app.inject({ method: "GET", url: "/health/ready" });
      expect(res.statusCode).toBe(503);
    } finally {
      await app.close();
      await closeTestDeps(deps);
    }
  });
});
