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

export { buildApp };
