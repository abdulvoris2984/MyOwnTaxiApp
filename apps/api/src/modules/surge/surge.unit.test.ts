import { describe, expect, it } from "vitest";
import {
  applyEwma,
  applyHysteresis,
  applySpatialSmoothing,
  computeSurgeBatch,
  evaluatePiecewiseCurve,
  type SurgeCalcParams,
} from "./surge-calculator";

const BASE_PARAMS: SurgeCalcParams = {
  enabled: true,
  emergency: false,
  weights: { eyeballs: 1, searching: 2, unfulfilled: 3, neighborSupply: 0.5, finishingSupply: 0.5 },
  alpha: 1,
  beta: 2,
  ewmaLambda: 0.3,
  spatialWeight: 0.4,
  hysteresisStep: 0.1,
  curve: [
    [1.0, 1.0],
    [1.5, 1.3],
    [3.0, 2.0],
    [5.0, 2.5],
  ],
  maxMultiplier: 2.5,
  minDemand: 3,
};

describe("Фаза 11 (unit): чистый калькулятор Surge (кривая, EWMA, соседи, гистерезис, аварийный режим)", () => {
  it("кусочно-линейная кривая точно считает граничные точки, minDemand и потолок", () => {
    expect(evaluatePiecewiseCurve(4.0, 2, BASE_PARAMS.curve, 3, 2.5)).toBe(1.0); // demand < minDemand
    expect(evaluatePiecewiseCurve(0.8, 10, BASE_PARAMS.curve, 3, 2.5)).toBe(1.0);
    expect(evaluatePiecewiseCurve(1.5, 10, BASE_PARAMS.curve, 3, 2.5)).toBeCloseTo(1.3, 4);
    expect(evaluatePiecewiseCurve(2.25, 10, BASE_PARAMS.curve, 3, 2.5)).toBeCloseTo(1.65, 4);
    expect(evaluatePiecewiseCurve(9.0, 50, BASE_PARAMS.curve, 3, 2.5)).toBe(2.5); // cap
  });

  it("EWMA сходится к постоянному входу, а пространственное сглаживание сглаживает границу", () => {
    let val = 1.0;
    for (let i = 0; i < 30; i++) val = applyEwma(2.0, val, 0.3);
    expect(val).toBeCloseTo(2.0, 3);

    expect(applySpatialSmoothing(2.0, [], 0.4)).toBe(2.0);
    expect(applySpatialSmoothing(2.0, [1.0, 1.0, 1.0], 0.4)).toBeCloseTo(1.6, 5);
  });

  it("гистерезис игнорирует мелкое колебание ±0.04 и переключается после 2 устойчивых тиков", () => {
    const prev = { ewma: 1.2, published: 1.2, pendingValue: null, pendingTicks: 0 };
    const noise = applyHysteresis(1.24, prev, 0.1, 2.5);
    expect(noise.published).toBe(1.2);
    expect(noise.pendingTicks).toBe(0);

    const tick1 = applyHysteresis(1.42, prev, 0.1, 2.5);
    expect(tick1.published).toBe(1.2); // 1-й шаг — ещё ждём подтверждения
    expect(tick1.pendingTicks).toBe(1);

    const tick2 = applyHysteresis(1.44, { ...prev, ...tick1 }, 0.1, 2.5);
    expect(tick2.published).toBe(1.4); // 2-й шаг — зафиксировано!
  });

  it("аварийный режим принудительно возвращает ×1.0 для всех ячеек", () => {
    const out = computeSurgeBatch(
      [{ h3: "882a100d2dfffff", eyeballs: 50, searching: 20, unfulfilled: 10, supply: 0, neighbors: [] }],
      new Map(),
      { ...BASE_PARAMS, emergency: true },
    );
    expect(out[0]?.publishedMultiplier).toBe(1.0);
  });
});
