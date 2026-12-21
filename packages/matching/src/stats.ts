/**
 * Коэффициент Джини неравенства распределения (0 = идеально поровну, → 1 = всё у одного).
 * Используется для построения границы Парето «средний ETA подачи ↔ справедливость водителей» (§12.1-G).
 */
export function giniCoefficient(values: readonly number[]): number {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0);
  const n = clean.length;
  if (n === 0) return 0;
  const sum = clean.reduce((a, b) => a + b, 0);
  if (sum <= 0) return 0;

  const sorted = [...clean].sort((a, b) => a - b);
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    weighted += (2 * (i + 1) - n - 1) * (sorted[i] ?? 0);
  }
  return Math.round((weighted / (n * sum)) * 10_000) / 10_000;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Парный бутстреп 95% доверительного интервала разницы `(variantA[i] - variantB[i])` (§12.1-I).
 * Если 0 не попадает в `[ciLow, ciHigh]`, различие статистически значимо.
 */
export function bootstrapPairedDiffCI(
  variantA: readonly number[],
  variantB: readonly number[],
  resamples = 2000,
  seed = 42,
): { meanDiff: number; ci95: [number, number]; significant: boolean } {
  const n = Math.min(variantA.length, variantB.length);
  if (n === 0) return { meanDiff: 0, ci95: [0, 0], significant: false };

  const diffs = Array.from({ length: n }, (_, i) => (variantA[i] ?? 0) - (variantB[i] ?? 0));
  const meanDiff = diffs.reduce((a, b) => a + b, 0) / n;

  const rng = mulberry32(seed);
  const means = new Float64Array(resamples);
  for (let b = 0; b < resamples; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += diffs[Math.floor(rng() * n)] ?? 0;
    }
    means[b] = s / n;
  }

  means.sort();
  const lo = means[Math.floor(resamples * 0.025)] ?? meanDiff;
  const hi = means[Math.min(resamples - 1, Math.floor(resamples * 0.975))] ?? meanDiff;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    meanDiff: r2(meanDiff),
    ci95: [r2(lo), r2(hi)],
    significant: lo > 0 || hi < 0,
  };
}
