import { describe, expect, it } from "vitest";
import { angularDiffDeg, prepareRouteIndex, projectOntoPolyline } from "./route-progress";

describe("@taxi/geo: проекция точки на маршрут (Фаза 9)", () => {
  it("проекция на прямой участок и поперечное отклонение (cross-track)", () => {
    const route = prepareRouteIndex([
      { lat: 41.311, lon: 69.279 },
      { lat: 41.311, lon: 69.291 }, // ~1000 м на восток
    ]);
    // Точка на середине отрезка, смещённая на ~50 м к северу
    const res = projectOntoPolyline({ lat: 41.31145, lon: 69.285 }, route);
    expect(res.segmentIdx).toBe(0);
    expect(res.alongTrackM).toBeGreaterThan(450);
    expect(res.alongTrackM).toBeLessThan(550);
    expect(res.crossTrackM).toBeGreaterThan(45);
    expect(res.crossTrackM).toBeLessThan(55);
    expect(Math.abs(res.alongTrackM + res.remainingM - route.totalM)).toBeLessThan(0.01);
  });

  it("точки до начала и после конца зажимаются в [0, totalM]", () => {
    const route = prepareRouteIndex([
      { lat: 41.311, lon: 69.279 },
      { lat: 41.311, lon: 69.285 },
    ]);
    const before = projectOntoPolyline({ lat: 41.311, lon: 69.275 }, route);
    expect(before.alongTrackM).toBe(0);
    expect(before.t).toBe(0);

    const after = projectOntoPolyline({ lat: 41.311, lon: 69.29 }, route);
    expect(after.alongTrackM).toBeCloseTo(route.totalM, 2);
    expect(after.remainingM).toBe(0);
    expect(after.t).toBe(1);
  });

  it("окно поиска не перепрыгивает на обратную ветку маршрута с разворотом (петля)", () => {
    // Прямо на восток (4 отрезка), разворот и обратно по той же улице (4 отрезка)
    const pts = [
      { lat: 41.311, lon: 69.27 },
      { lat: 41.311, lon: 69.275 },
      { lat: 41.311, lon: 69.28 },
      { lat: 41.311, lon: 69.285 },
      { lat: 41.311, lon: 69.29 },
      { lat: 41.31105, lon: 69.285 },
      { lat: 41.31105, lon: 69.28 },
      { lat: 41.31105, lon: 69.275 },
      { lat: 41.31105, lon: 69.27 },
    ];
    const route = prepareRouteIndex(pts);
    // В начале пути (fromIdx=0, windowSize=3) остаёмся на первой ветке, а не на 7-м сегменте
    const forward = projectOntoPolyline({ lat: 41.31102, lon: 69.2775 }, route, 0, 3);
    expect(forward.segmentIdx).toBeLessThanOrEqual(3);

    // На обратной ветке (fromIdx=5, windowSize=3) остаёмся на обратной ветке
    const back = projectOntoPolyline({ lat: 41.31102, lon: 69.2775 }, route, 5, 3);
    expect(back.segmentIdx).toBeGreaterThanOrEqual(5);
  });

  it("угловая разница корректно переходит через 0°/360°", () => {
    expect(angularDiffDeg(10, 350)).toBeCloseTo(20, 5);
    expect(angularDiffDeg(90, 270)).toBeCloseTo(180, 5);
    expect(angularDiffDeg(0, 0)).toBe(0);
  });
});
