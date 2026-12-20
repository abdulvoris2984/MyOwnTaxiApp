import { describe, expect, it } from "vitest";
import { applyGpsNoise, RouteFollower, SeededRng } from "./index";

describe("@taxi/sim-core: детерминированный PRNG, RouteFollower и шум GPS (Фаза 6)", () => {
  it("одинаковое зерно даёт идентичную последовательность координат с шумом", () => {
    const base = { lat: 41.3111, lon: 69.2797 };
    const cfg = { sigmaM: 12, outlierProb: 0.05, dropoutProb: 0.05 };
    const rng1 = new SeededRng(42);
    const rng2 = new SeededRng(42);

    const run1 = Array.from({ length: 25 }, () => applyGpsNoise(base, cfg, rng1));
    const run2 = Array.from({ length: 25 }, () => applyGpsNoise(base, cfg, rng2));
    expect(run1).toEqual(run2);
  });

  it("RouteFollower плавно ведёт машину вдоль маршрута и завершает в конечной точке", () => {
    const follower = new RouteFollower([
      { lat: 41.3111, lon: 69.2797 },
      { lat: 41.3161, lon: 69.2797 },
      { lat: 41.3161, lon: 69.2857 },
    ]);

    expect(follower.totalDistanceM).toBeGreaterThan(900);
    const s1 = follower.advance(10, 10); // 100 м на север
    expect(s1.done).toBe(false);
    expect(s1.bearingDeg).toBeLessThan(5);
    expect(s1.lat).toBeGreaterThan(41.3111);

    const end = follower.advance(200, 15);
    expect(end.done).toBe(true);
    expect(end.lat).toBeCloseTo(41.3161, 5);
    expect(end.lon).toBeCloseTo(69.2857, 5);
  });
});
