import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Clock } from "./clock";

export const INSTANCE_KEY_PREFIX = "ops:instance:";
const TTL_S = 30;
const BEAT_EVERY_MS = 10_000;

/**
 * Паттерн «heartbeat + TTL»: инстанс каждые 10 с продлевает ключ, живущий 30 с.
 * Перестал продлевать (упал, завис) — ключ исчез сам, и все видят, что инстанса больше нет.
 * Тот же приём в Фазе 6 покажет, какие водители онлайн.
 */
export function startHeartbeat(deps: { redis: Redis; log: Logger; clock: Clock; instanceId: string; version: string }) {
  const key = `${INSTANCE_KEY_PREFIX}${deps.instanceId}`;
  const startedAt = deps.clock.now().toISOString();

  const beat = async () => {
    try {
      await deps.redis
        .multi()
        .hset(key, {
          instanceId: deps.instanceId,
          version: deps.version,
          pid: String(process.pid),
          startedAt,
          lastBeatAt: deps.clock.now().toISOString(),
        })
        .expire(key, TTL_S)
        .exec();
    } catch (err) {
      deps.log.warn({ err: (err as Error).message }, "heartbeat: не удалось записать в Redis");
    }
  };

  void beat();
  const timer = setInterval(beat, BEAT_EVERY_MS);
  timer.unref();

  return {
    async stop(): Promise<void> {
      clearInterval(timer);
      await deps.redis.del(key).catch(() => {});
    },
  };
}
