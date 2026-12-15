import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { closeTestDeps, createTestDeps } from "../../test/helpers";
import { FixedClock } from "../clock";
import { checkFixedWindow } from "./fixed-window";
import { consumeTokenBucket } from "./token-bucket";

describe("Rate limiting в Redis (Fixed Window vs Token Bucket на Lua)", () => {
  let deps: AppDeps;

  beforeAll(async () => {
    deps = await createTestDeps();
  });

  afterAll(async () => {
    await closeTestDeps(deps);
  });

  it("Fixed Window демонстрирует проблему стыка окон: пропускает двойную пачку за 20 мс", async () => {
    const clock = new FixedClock(new Date("2026-12-15T10:00:00.990Z"));
    const subject = `test-fw-${Date.now()}`;

    // Конец первой секунды: 3 из 3 разрешены, 4-й отклонён
    for (let i = 0; i < 3; i++) {
      expect((await checkFixedWindow(deps.redis, clock, { scope: "geo", subject, limitPerSec: 3 })).allowed).toBe(true);
    }
    expect((await checkFixedWindow(deps.redis, clock, { scope: "geo", subject, limitPerSec: 3 })).allowed).toBe(false);

    // Спустя всего 20 мс началась новая секунда — и снова проходят ещё 3 запроса (6 запросов за 20 мс!)
    clock.advance(20);
    for (let i = 0; i < 3; i++) {
      expect((await checkFixedWindow(deps.redis, clock, { scope: "geo", subject, limitPerSec: 3 })).allowed).toBe(true);
    }
  });

  it("Token Bucket (Lua): разрешает всплеск до capacity, блокирует сверх него и плавно пополняется", async () => {
    const clock = new FixedClock(new Date("2026-12-15T10:00:00.000Z"));
    const key = `rl:tb:geo-ac:test-${Date.now()}`;
    const policy = { capacity: 10, refillPerSec: 5, ttlS: 60 };

    try {
      // Всплеск из 10 запросов проходит целиком
      for (let i = 0; i < 10; i++) {
        const res = await consumeTokenBucket({ redis: deps.redis, clock }, key, policy);
        expect(res.allowed).toBe(true);
      }

      // 11-й в ту же миллисекунду получает отказ с Retry-After = 1 с (нужно 200 мс до 1 жетона)
      const blocked = await consumeTokenBucket({ redis: deps.redis, clock }, key, policy);
      expect(blocked.allowed).toBe(false);
      expect(blocked.retryAfterMs).toBe(200);
      expect(blocked.retryAfterS).toBe(1);

      // Проверяем, что в Redis лежит Hash { tokens, ts } с TTL ~60 с
      const hash = await deps.redis.hgetall(key);
      expect(Number(hash.tokens)).toBe(0);
      expect(await deps.redis.ttl(key)).toBeGreaterThan(50);

      // Через 200 мс накопился ровно 1 жетон (5 жетонов/с × 0,2 с = 1)
      clock.advance(200);
      const refilled = await consumeTokenBucket({ redis: deps.redis, clock }, key, policy);
      expect(refilled.allowed).toBe(true);
      expect(refilled.remaining).toBe(0);
    } finally {
      await deps.redis.del(key);
    }
  });
});
