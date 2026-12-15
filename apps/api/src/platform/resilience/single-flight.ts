import type { Redis } from "ioredis";
import { newId } from "../ids";

/**
 * Безопасное снятие блокировки в Redis: удаляем ключ, ТОЛЬКО если его токен всё ещё наш.
 * Без Lua-проверки опоздавший инстанс мог бы удалить чужую блокировку, выданную после истечения PX.
 */
const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type SingleFlightResult<T> = {
  value: T;
  /** true — ответ получен ожиданием уже идущего запроса, без второго похода к провайдеру. */
  shared: boolean;
};

/**
 * Single-Flight — защита от cache stampede («лавины» промахов кэша):
 *   1) внутри одного Node-процесса объединяет конкурентные вызовы через Map<key, Promise>;
 *   2) между несколькими инстансами API координируется короткой блокировкой SET NX PX в Redis.
 */
export class SingleFlight {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  async run<T>(
    key: string,
    work: () => Promise<T>,
    distributed?: {
      redis: Redis;
      lockKey: string;
      lockTtlMs?: number;
      pollIntervalMs?: number;
      readCached: () => Promise<T | null>;
    },
  ): Promise<SingleFlightResult<T>> {
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      const value = await existing;
      return { value, shared: true };
    }

    let sharedFromPeer = false;
    const promise = (async (): Promise<T> => {
      if (!distributed) {
        return work();
      }

      const lockTtlMs = distributed.lockTtlMs ?? 3_000;
      const pollMs = distributed.pollIntervalMs ?? 40;
      const token = newId();

      let acquired = false;
      try {
        const res = await distributed.redis.set(distributed.lockKey, token, "PX", lockTtlMs, "NX");
        acquired = res === "OK";
      } catch {
        // Redis недоступен — выполняем запрос напрямую, не блокируя пользователя
        return work();
      }

      if (acquired) {
        try {
          return await work();
        } finally {
          try {
            await distributed.redis.eval(RELEASE_LOCK_LUA, 1, distributed.lockKey, token);
          } catch {
            // ключ сам истечёт по PX
          }
        }
      }

      // Другой инстанс API уже пошёл к провайдеру — коротко ждём наполнения общего кэша
      const deadline = Date.now() + lockTtlMs;
      while (Date.now() < deadline) {
        await sleep(pollMs);
        const cached = await distributed.readCached();
        if (cached !== null) {
          sharedFromPeer = true;
          return cached;
        }
        try {
          const stillLocked = await distributed.redis.exists(distributed.lockKey);
          if (stillLocked === 0) break;
        } catch {
          break;
        }
      }

      const afterLock = await distributed.readCached();
      if (afterLock !== null) {
        sharedFromPeer = true;
        return afterLock;
      }

      // Соседний инстанс упал или не успел записать кэш — подхватываем сами
      return work();
    })();

    this.inFlight.set(key, promise);
    try {
      const value = await promise;
      return { value, shared: sharedFromPeer };
    } finally {
      this.inFlight.delete(key);
    }
  }
}
