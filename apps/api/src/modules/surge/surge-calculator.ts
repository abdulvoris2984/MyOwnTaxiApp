export type SurgeCurvePoint = [number, number];

export type SurgeWeights = {
  eyeballs: number;
  searching: number;
  unfulfilled: number;
  neighborSupply: number;
  finishingSupply: number;
};

export type SurgeCellSignals = {
  h3: string;
  eyeballs: number;
  searching: number;
  unfulfilled: number;
  supply: number;
  neighbors: string[];
};

export type SurgeCellMemory = {
  ewma: number;
  published: number;
  pendingValue: number | null;
  pendingTicks: number;
};

export type SurgeCalcParams = {
  enabled: boolean;
  emergency: boolean;
  weights: SurgeWeights;
  alpha: number;
  beta: number;
  ewmaLambda: number;
  spatialWeight: number;
  hysteresisStep: number;
  curve: SurgeCurvePoint[];
  maxMultiplier: number;
  minDemand: number;
};

export type SurgeCellOutput = {
  h3: string;
  eyeballs: number;
  searching: number;
  unfulfilled: number;
  demand: number;
  supply: number;
  pressure: number;
  rawMultiplier: number;
  ewmaMultiplier: number;
  smoothedMultiplier: number;
  publishedMultiplier: number;
  nextMemory: SurgeCellMemory;
};

export function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

export function computeDemand(
  signals: Pick<SurgeCellSignals, "eyeballs" | "searching" | "unfulfilled">,
  weights: SurgeWeights,
): number {
  return (
    signals.eyeballs * weights.eyeballs +
    signals.searching * weights.searching +
    signals.unfulfilled * weights.unfulfilled
  );
}

/** Давление со сглаживанием Лапласа `(demand + alpha) / (supply + beta)`. */
export function computePressure(demand: number, supply: number, alpha: number, beta: number): number {
  return (demand + alpha) / Math.max(0.01, supply + beta);
}

/** Кусочно-линейная кривая давления → сырой коэффициент, с порогом `minDemand` и потолком `maxMultiplier`. */
export function evaluatePiecewiseCurve(
  pressure: number,
  demand: number,
  curve: readonly SurgeCurvePoint[],
  minDemand: number,
  maxMultiplier: number,
): number {
  if (demand < minDemand || curve.length === 0) return 1.0;

  const sorted = [...curve].sort((a, b) => a[0] - b[0]);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (!first || !last) return 1.0;

  if (pressure <= first[0]) return Math.min(maxMultiplier, Math.max(1.0, first[1]));
  if (pressure >= last[0]) return Math.min(maxMultiplier, Math.max(1.0, last[1]));

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (!a || !b) continue;
    if (pressure >= a[0] && pressure <= b[0]) {
      const span = b[0] - a[0];
      const t = span > 1e-9 ? (pressure - a[0]) / span : 0;
      const val = a[1] + t * (b[1] - a[1]);
      return Math.min(maxMultiplier, Math.max(1.0, val));
    }
  }

  return 1.0;
}

/** Экспоненциальное сглаживание во времени (EWMA). */
export function applyEwma(raw: number, prevEwma: number, lambda: number): number {
  return lambda * raw + (1 - lambda) * prevEwma;
}

/** Пространственное сглаживание: `(1 - w) * self + w * avg(neighbors)`. */
export function applySpatialSmoothing(
  selfVal: number,
  neighborValues: readonly number[],
  spatialWeight: number,
): number {
  if (neighborValues.length === 0 || spatialWeight <= 0) return selfVal;
  const avg = neighborValues.reduce((acc, v) => acc + v, 0) / neighborValues.length;
  return (1 - spatialWeight) * selfVal + spatialWeight * avg;
}

/**
 * Гистерезис + округление до 0,1:
 * опубликованный коэффициент меняется, только если кандидат отличается >= `hysteresisStep`
 * и удерживается 2 шага подряд (гасит «мигание» ×1,2 ↔ ×1,3).
 */
export function applyHysteresis(
  smoothed: number,
  prev: SurgeCellMemory,
  hysteresisStep: number,
  maxMultiplier: number,
): { published: number; pendingValue: number | null; pendingTicks: number } {
  const candidate = Math.min(maxMultiplier, Math.max(1.0, roundToTenth(smoothed)));
  if (hysteresisStep <= 0) {
    return { published: candidate, pendingValue: null, pendingTicks: 0 };
  }

  if (Math.abs(candidate - prev.published) + 1e-9 < hysteresisStep) {
    return { published: prev.published, pendingValue: null, pendingTicks: 0 };
  }

  // Направление сдвига совпало с прошлым шагом → считаем последовательные тики
  const sameDirection =
    prev.pendingValue !== null &&
    Math.sign(prev.pendingValue - prev.published) === Math.sign(candidate - prev.published);
  const nextTicks = sameDirection ? prev.pendingTicks + 1 : 1;

  if (nextTicks >= 2) {
    return { published: candidate, pendingValue: null, pendingTicks: 0 };
  }

  return { published: prev.published, pendingValue: candidate, pendingTicks: nextTicks };
}

/** Полный чистый шаг расчёта surge по всем активным ячейкам зоны. */
export function computeSurgeBatch(
  cells: readonly SurgeCellSignals[],
  memory: ReadonlyMap<string, SurgeCellMemory>,
  params: SurgeCalcParams,
): SurgeCellOutput[] {
  // Fail-safe / аварийный режим / выключенный surge → мгновенно ×1,0 везде
  if (!params.enabled || params.emergency) {
    return cells.map((c) => ({
      h3: c.h3,
      eyeballs: c.eyeballs,
      searching: c.searching,
      unfulfilled: c.unfulfilled,
      demand: computeDemand(c, params.weights),
      supply: c.supply,
      pressure: computePressure(computeDemand(c, params.weights), c.supply, params.alpha, params.beta),
      rawMultiplier: 1.0,
      ewmaMultiplier: 1.0,
      smoothedMultiplier: 1.0,
      publishedMultiplier: 1.0,
      nextMemory: { ewma: 1.0, published: 1.0, pendingValue: null, pendingTicks: 0 },
    }));
  }

  // Шаг 1: давление, кривая, EWMA для каждой ячейки
  const stage1 = new Map<
    string,
    {
      cell: SurgeCellSignals;
      demand: number;
      pressure: number;
      raw: number;
      ewma: number;
      prev: SurgeCellMemory;
    }
  >();

  for (const cell of cells) {
    const prev = memory.get(cell.h3) ?? { ewma: 1.0, published: 1.0, pendingValue: null, pendingTicks: 0 };
    const demand = computeDemand(cell, params.weights);
    const pressure = computePressure(demand, cell.supply, params.alpha, params.beta);
    const raw = evaluatePiecewiseCurve(pressure, demand, params.curve, params.minDemand, params.maxMultiplier);
    const ewma = applyEwma(raw, prev.ewma, params.ewmaLambda);
    stage1.set(cell.h3, { cell, demand, pressure, raw, ewma, prev });
  }

  // Шаг 2: пространственное сглаживание по соседям + гистерезис
  const out: SurgeCellOutput[] = [];
  for (const s of stage1.values()) {
    const neighborVals = s.cell.neighbors
      .filter((n) => n !== s.cell.h3)
      .map((n) => stage1.get(n)?.ewma ?? memory.get(n)?.ewma ?? 1.0);
    const smoothed = applySpatialSmoothing(s.ewma, neighborVals, params.spatialWeight);
    const hyst = applyHysteresis(smoothed, s.prev, params.hysteresisStep, params.maxMultiplier);

    out.push({
      h3: s.cell.h3,
      eyeballs: s.cell.eyeballs,
      searching: s.cell.searching,
      unfulfilled: s.cell.unfulfilled,
      demand: Math.round(s.demand * 100) / 100,
      supply: Math.round(s.cell.supply * 100) / 100,
      pressure: Math.round(s.pressure * 1000) / 1000,
      rawMultiplier: Math.round(s.raw * 100) / 100,
      ewmaMultiplier: Math.round(s.ewma * 100) / 100,
      smoothedMultiplier: Math.round(smoothed * 100) / 100,
      publishedMultiplier: hyst.published,
      nextMemory: {
        ewma: Math.round(s.ewma * 1000) / 1000,
        published: hyst.published,
        pendingValue: hyst.pendingValue,
        pendingTicks: hyst.pendingTicks,
      },
    });
  }

  return out;
}
