import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Clock } from "../clock";
import type { RateLimitDecision } from "./fixed-window";

/**
 * Атомарный Token Bucket («ведро жетонов») на Lua в Redis.
 * Почему Lua, а не «прочитал в Node → посчитал → записал»: между чтением и записью два параллельных
 * запроса (или два инстанса API) увидят одно и то же число жетонов и спишут один жетон дважды.
 */
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local ttl_s = tonumber(ARGV[5])

local data = redis.call("HMGET", key, "tokens", "ts")
local tokens = tonumber(data[1])
local last_ms = tonumber(data[2])

if tokens == nil or last_ms == nil then
  tokens = capacity
  last_ms = now_ms
else
  local elapsed_s = math.max(0, (now_ms - last_ms) / 1000.0)
  tokens = math.min(capacity, tokens + elapsed_s * rate)
end

if tokens >= cost then
  tokens = tokens - cost
  redis.call("HSET", key, "tokens", string.format("%.6f", tokens), "ts", tostring(now_ms))
  redis.call("EXPIRE", key, ttl_s)
  return { 1, math.floor(tokens), 0 }
else
  redis.call("HSET", key, "tokens", string.format("%.6f", tokens), "ts", tostring(now_ms))
  redis.call("EXPIRE", key, ttl_s)
  local needed = cost - tokens
  local retry_ms = math.ceil((needed / rate) * 1000.0)
  return { 0, 0, retry_ms }
end
`;

export type TokenBucketPolicy = {
  /** Вместимость ведра — максимальный короткий всплеск (быстрый набор с клавиатуры). */
  capacity: number;
  /** Скорость пополнения, жетонов в секунду — средняя устойчивая частота. */
  refillPerSec: number;
  /** Время жизни ключа без активности, секунд. */
  ttlS?: number;
  /** Сколько жетонов стоит один запрос (по умолчанию 1). */
  cost?: number;
};

export async function consumeTokenBucket(
  deps: { redis: Redis; clock: Clock; log?: Logger },
  key: string,
  policy: TokenBucketPolicy,
): Promise<RateLimitDecision> {
  const ttlS = policy.ttlS ?? 60;
  const cost = policy.cost ?? 1;
  const nowMs = deps.clock.now().getTime();

  try {
    const raw = (await deps.redis.eval(
      TOKEN_BUCKET_LUA,
      1,
      key,
      String(policy.capacity),
      String(policy.refillPerSec),
      String(nowMs),
      String(cost),
      String(ttlS),
    )) as [number, number, number];

    const allowed = raw[0] === 1;
    const remaining = Number(raw[1] ?? 0);
    const retryAfterMs = Number(raw[2] ?? 0);
    return {
      allowed,
      remaining,
      retryAfterMs,
      retryAfterS: allowed ? 0 : Math.max(1, Math.ceil(retryAfterMs / 1000)),
    };
  } catch (err) {
    // Redis — оперативная память (ADR 0002): при его кратковременном сбое не роняем пользовательский запрос
    deps.log?.warn({ err: (err as Error).message, key }, "rate-limiter в Redis недоступен — пропускаю запрос");
    return { allowed: true, remaining: policy.capacity, retryAfterMs: 0, retryAfterS: 0 };
  }
}
