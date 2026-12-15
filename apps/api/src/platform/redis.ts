import { once } from "node:events";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Config } from "./config";
import { withTimeout } from "./timeout";

/**
 * Клиент Redis. Важные настройки:
 * - enableOfflineQueue: false — если Redis недоступен, команда сразу падает с ошибкой,
 *   а не копится в очереди (иначе запросы пользователей зависали бы);
 * - commandTimeout — потолок ожидания одной команды;
 * - retryStrategy — переподключение в фоне с растущей задержкой (потолок 5 с).
 */
export function createRedis(config: Pick<Config, "redisUrl" | "instanceId">, log: Logger): Redis {
  const redis = new Redis(config.redisUrl, {
    connectionName: `yc-${config.instanceId}`,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    commandTimeout: 1_000,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
  });
  let lastErrorLogAt = 0;
  // Обработчик 'error' обязателен: без него Node упадёт на первой же сетевой ошибке
  redis.on("error", (err) => {
    const now = Date.now();
    if (now - lastErrorLogAt > 5_000) {
      lastErrorLogAt = now;
      log.warn({ err: err.message }, "Redis: ошибка соединения");
    }
  });
  redis.on("ready", () => log.info("Redis: соединение готово"));
  return redis;
}

/** Ждём первого подключения при старте (не дольше maxWaitMs). */
export async function waitForRedis(redis: Redis, maxWaitMs = 30_000): Promise<void> {
  if (redis.status === "ready") return;
  await once(redis, "ready", { signal: AbortSignal.timeout(maxWaitMs) });
}

export type RedisCheck = { ok: boolean; latencyMs: number | null; error?: string };

export async function checkRedis(redis: Redis, timeoutMs = 500): Promise<RedisCheck> {
  const started = performance.now();
  try {
    await withTimeout(redis.ping(), timeoutMs, "redis");
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    return { ok: false, latencyMs: null, error: (err as Error).message };
  }
}
