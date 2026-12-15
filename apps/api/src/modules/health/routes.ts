import { HealthLive, HealthReady } from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import { checkDb } from "../../platform/db";
import type { App } from "../../platform/http";
import { checkRedis } from "../../platform/redis";

export function registerHealthRoutes(app: App, deps: AppDeps): void {
  // Liveness: «процесс жив?» Не трогает внешние зависимости — иначе падение Redis
  // вызывало бы бесконечные перезапуски API, которые Redis не починят.
  app.get(
    "/health/live",
    { schema: { tags: ["health"], summary: "Процесс жив", response: { 200: HealthLive } } },
    async () => ({
      status: "ok" as const,
      uptimeS: Math.floor((deps.clock.now().getTime() - deps.startedAt.getTime()) / 1000),
      eventLoopLagMs: deps.eventLoop.lagMs(),
    }),
  );

  // Readiness: «могу ли обслуживать трафик?» PostgreSQL + Redis, по 500 мс на проверку.
  app.get(
    "/health/ready",
    {
      schema: {
        tags: ["health"],
        summary: "Готов ли принимать запросы",
        response: { 200: HealthReady, 503: HealthReady },
      },
    },
    async (_request, reply) => {
      const [postgres, redis] = await Promise.all([checkDb(deps.sql), checkRedis(deps.redis)]);
      const ready = postgres.ok && redis.ok && !deps.shutdown.isShuttingDown;
      return reply
        .status(ready ? 200 : 503)
        .send({ status: ready ? "ready" : "not_ready", checks: { postgres, redis } });
    },
  );
}
