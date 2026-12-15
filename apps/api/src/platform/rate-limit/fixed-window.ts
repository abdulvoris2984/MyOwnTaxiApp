import type { Redis } from "ioredis";
import type { Clock } from "../clock";

export type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  retryAfterS: number;
};

/**
 * Учебный лимитер «фиксированное окно» (Fixed Window Counter): rl:fw:{scope}:{subject}:{epochSec}.
 * Плюс: предельно простой (INCR + EXPIRE).
 * Минус (почему не основной): на стыке двух секунд (t = 0.99 с и t = 1.01 с) пропускает двойную пачку 2 × limit.
 */
export async function checkFixedWindow(
  redis: Redis,
  clock: Clock,
  opts: { scope: string; subject: string; limitPerSec: number },
): Promise<RateLimitDecision> {
  const nowMs = clock.now().getTime();
  const epochSec = Math.floor(nowMs / 1000);
  const key = `rl:fw:${opts.scope}:${opts.subject}:${epochSec}`;

  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, 2);
  }

  if (count <= opts.limitPerSec) {
    return {
      allowed: true,
      remaining: opts.limitPerSec - count,
      retryAfterMs: 0,
      retryAfterS: 0,
    };
  }

  const retryAfterMs = Math.max(1, (epochSec + 1) * 1000 - nowMs);
  return {
    allowed: false,
    remaining: 0,
    retryAfterMs,
    retryAfterS: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
}
