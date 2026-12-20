import type { Redis } from "ioredis";
import { newId } from "../ids";

/** Снять блокировку, только если она всё ещё НАША (сравнение токена + DEL атомарно на Lua). */
const RELEASE_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export type LeaseResult<T> = { acquired: true; value: T } | { acquired: false };

/**
 * Аренда (lease) на Redis: при нескольких экземплярах API фоновую задачу выполняет только один.
 * SET lock:job:{name} <token> NX PX ttl — кто первый, тот и работает; TTL освобождает блокировку,
 * даже если процесс упал посреди работы. Освобождаем по токену: чужую (перехваченную после TTL) не трогаем.
 */
export async function withLease<T>(
  redis: Redis,
  name: string,
  ttlMs: number,
  work: () => Promise<T>,
): Promise<LeaseResult<T>> {
  const key = `lock:job:${name}`;
  const token = newId();
  const ok = await redis.set(key, token, "PX", ttlMs, "NX");
  if (ok !== "OK") return { acquired: false };
  try {
    return { acquired: true, value: await work() };
  } finally {
    await redis.eval(RELEASE_LEASE_LUA, 1, key, token).catch(() => undefined);
  }
}
