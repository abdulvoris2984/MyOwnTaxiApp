import { describe, expect, it } from "vitest";
import { FixedClock } from "../clock";
import { CircuitBreaker, CircuitOpenError } from "./circuit-breaker";
import { SingleFlight } from "./single-flight";

describe("CircuitBreaker", () => {
  it("closed → open после серии ошибок → half-open после cooldown → closed после успешной пробы", async () => {
    const clock = new FixedClock(new Date("2026-12-15T10:00:00.000Z"));
    const breaker = new CircuitBreaker({ name: "photon", clock, failureThreshold: 3, cooldownMs: 15_000 });

    let upstreamCalls = 0;
    const failFn = async () => {
      upstreamCalls += 1;
      throw new Error("connect ECONNREFUSED");
    };

    for (let i = 0; i < 3; i++) {
      await expect(breaker.execute(failFn)).rejects.toThrow("ECONNREFUSED");
    }
    expect(breaker.snapshot().state).toBe("open");
    expect(upstreamCalls).toBe(3);

    // В состоянии open запросы отклоняются мгновенно, не вызывая провайдера
    await expect(breaker.execute(failFn)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(upstreamCalls).toBe(3);

    // Прошло 15 с cooldown → состояние half-open: пропускаем ровно один пробный запрос
    clock.advance(15_000);
    expect(breaker.snapshot().state).toBe("half-open");

    const ok = await breaker.execute(async () => {
      upstreamCalls += 1;
      return "recovered";
    });
    expect(ok).toBe("recovered");
    expect(breaker.snapshot().state).toBe("closed");
    expect(breaker.snapshot().failures).toBe(0);
    expect(upstreamCalls).toBe(4);
  });

  it("неудачная проба в half-open мгновенно возвращает выключатель обратно в open", async () => {
    const clock = new FixedClock(new Date("2026-12-15T10:00:00.000Z"));
    const breaker = new CircuitBreaker({ name: "photon", clock, failureThreshold: 2, cooldownMs: 10_000 });

    await expect(breaker.execute(async () => Promise.reject(new Error("timeout 1")))).rejects.toThrow();
    await expect(breaker.execute(async () => Promise.reject(new Error("timeout 2")))).rejects.toThrow();
    expect(breaker.snapshot().state).toBe("open");

    clock.advance(10_000);
    await expect(breaker.execute(async () => Promise.reject(new Error("still dead")))).rejects.toThrow("still dead");
    expect(breaker.snapshot().state).toBe("open");
  });

  it("forceOpen и reset управляют состоянием из dev-панели", async () => {
    const clock = new FixedClock(new Date("2026-12-15T10:00:00.000Z"));
    const breaker = new CircuitBreaker({ name: "photon", clock });

    breaker.forceOpen(5_000, "Сломали кнопкой");
    expect(breaker.snapshot().state).toBe("open");
    expect(breaker.snapshot().lastError).toBe("Сломали кнопкой");
    await expect(breaker.execute(async () => 1)).rejects.toBeInstanceOf(CircuitOpenError);

    breaker.reset();
    expect(breaker.snapshot().state).toBe("closed");
    await expect(breaker.execute(async () => 42)).resolves.toBe(42);
  });
});

describe("SingleFlight", () => {
  it("20 конкурентных запросов с одним ключом делают ровно ОДИН вызов upstream", async () => {
    const sf = new SingleFlight();
    let upstreamCalls = 0;

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        sf.run("ac:amir-temur", async () => {
          upstreamCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return { items: ["Сквер Амира Темура"] };
        }),
      ),
    );

    expect(upstreamCalls).toBe(1);
    expect(results.filter((r) => !r.shared)).toHaveLength(1);
    expect(results.filter((r) => r.shared)).toHaveLength(19);
    for (const r of results) {
      expect(r.value).toEqual({ items: ["Сквер Амира Темура"] });
    }
  });
});
