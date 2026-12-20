import type { Redis } from "ioredis";
import pkg from "../../package.json" with { type: "json" };
import { buildApp } from "../app";
import type { AppDeps } from "../deps";
import { FixedClock } from "../platform/clock";
import { loadConfig } from "../platform/config";
import { createDb } from "../platform/db";
import { startEventLoopMonitor } from "../platform/event-loop";
import { createLogger } from "../platform/logger";
import { createRedis, waitForRedis } from "../platform/redis";

/** Настоящие PostgreSQL и Redis из docker-compose (нужен `npm run infra:up`). */
export async function createTestDeps(overrides: Partial<AppDeps> = {}): Promise<AppDeps> {
  const config = loadConfig();
  const log = createLogger(config);
  const redis = overrides.redis ?? createRedis(config, log);
  if (!overrides.redis) await waitForRedis(redis, 5_000);
  const started = new Date("2026-11-26T10:00:00.000Z");
  return {
    config,
    log,
    sql: createDb(config),
    redis,
    clock: new FixedClock(new Date(started.getTime() + 42_000)),
    eventLoop: startEventLoopMonitor(),
    shutdown: { isShuttingDown: false },
    version: pkg.version,
    startedAt: started,
    ...overrides,
  };
}

export async function closeTestDeps(deps: AppDeps): Promise<void> {
  deps.eventLoop.stop();
  await deps.sql.end({ timeout: 1 });
  (deps.redis as Redis).disconnect();
}

/** Все ключи по шаблону: SCAN отдаёт их порциями, поэтому обходим страницы до курсора "0". */
export async function scanAll(redis: Redis, pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = "0";
  do {
    const [next, batch] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 200);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== "0");
  return keys;
}

type InjectableApp = Awaited<ReturnType<typeof buildApp>>;

/**
 * Заголовок Authorization для тестового пользователя: настоящая сессия через dev-вход
 * (POST /api/v1/dev/auth/login-as) — тот же путь, что у кнопок быстрого входа в браузере.
 */
export async function bearerFor(app: InjectableApp, userId: string): Promise<{ authorization: string }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/dev/auth/login-as",
    payload: { userId, deviceName: "vitest" },
  });
  if (res.statusCode !== 200) throw new Error(`login-as ${userId} → ${res.statusCode}: ${res.body}`);
  return { authorization: `Bearer ${(res.json() as { accessToken: string }).accessToken}` };
}

/** Несколько пользователей сразу: { [userId]: { authorization } } */
export async function bearersFor(app: InjectableApp, userIds: readonly string[]) {
  const out: Record<string, { authorization: string }> = {};
  for (const id of userIds) out[id] = await bearerFor(app, id);
  return out;
}

export { buildApp };
