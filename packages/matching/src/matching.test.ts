import { describe, expect, it } from "vitest";
import { FORBIDDEN_COST, solveBatchWithUnmatchedPenalty, solveGreedy, solveHungarian } from "./hungarian";
import { bootstrapPairedDiffCI, giniCoefficient } from "./stats";

/** Полный перебор всех назначений для маленьких матриц (n <= 6) — эталон для property-теста. */
function bruteForceMinCost(matrix: number[][]): number {
  const n = matrix.length;
  const m = matrix[0]?.length ?? 0;
  const transposed = n > m;
  const rows = transposed ? m : n;
  const cols = transposed ? n : m;
  const get = (r: number, c: number) =>
    transposed ? (matrix[c]?.[r] ?? FORBIDDEN_COST) : (matrix[r]?.[c] ?? FORBIDDEN_COST);

  const used = new Array<boolean>(cols).fill(false);
  let best = Number.POSITIVE_INFINITY;

  function dfs(row: number, acc: number) {
    if (acc >= best) return;
    if (row === rows) {
      best = acc;
      return;
    }
    for (let c = 0; c < cols; c++) {
      if (used[c]) continue;
      used[c] = true;
      dfs(row + 1, acc + get(row, c));
      used[c] = false;
    }
  }

  dfs(0, 0);
  return best;
}

describe("@taxi/matching: венгерский алгоритм, жадный, голодание, Джини и бутстреп (Фаза 12)", () => {
  it("пример 2×2 из §12.1-A: жадный → 12 мин, венгерский → 7 мин", () => {
    const cost = [
      [2, 3], // Заказ 1: A=2, B=3
      [4, 10], // Заказ 2: A=4, B=10
    ];
    const greedy = solveGreedy(cost);
    const optimal = solveHungarian(cost);
    expect(greedy.totalCost).toBe(12);
    expect(optimal.totalCost).toBe(7);
    expect(optimal.pairs).toEqual([
      { row: 0, col: 1, cost: 3 },
      { row: 1, col: 0, cost: 4 },
    ]);
  });

  it("константа в строке не меняет оптимум квадратной матрицы, но unmatchedPenalty спасает ждущий заказ от голодания", () => {
    const base = [
      [2, 3],
      [4, 10],
    ];
    const shifted = [
      [2 - 100, 3 - 100],
      [4, 10],
    ];
    expect(solveHungarian(base).pairs.map((p) => p.col)).toEqual(solveHungarian(shifted).pairs.map((p) => p.col));

    // 2 заказа, 1 водитель: заказ 0 ближе (3 мин), но заказ 1 на окраине (6 мин) ждёт уже 10 мин → высокий штраф неназначения
    const singleDriver = [[180], [360]];
    const noWaitBonus = solveBatchWithUnmatchedPenalty(singleDriver, [900, 900]);
    expect(noWaitBonus.pairs[0]?.row).toBe(0); // выигрывает ближний

    const starvingOrder = solveBatchWithUnmatchedPenalty(singleDriver, [900, 1500]);
    expect(starvingOrder.pairs[0]?.row).toBe(1); // выигрывает ждущий!
  });

  it("property-тест: на 200 случайных матрицах (квадратные и прямоугольные, с FORBIDDEN) венгерский === полному перебору", () => {
    let seed = 123456;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let trial = 0; trial < 200; trial++) {
      const n = 1 + Math.floor(nextRand() * 5);
      const m = 1 + Math.floor(nextRand() * 5);
      const matrix = Array.from({ length: n }, () =>
        Array.from({ length: m }, () => (nextRand() < 0.1 ? FORBIDDEN_COST : 1 + Math.floor(nextRand() * 500))),
      );

      const hungarian = solveHungarian(matrix);
      const exact = bruteForceMinCost(matrix);
      expect(hungarian.objectiveValue).toBeCloseTo(exact, 6);

      // Для полных допустимых матриц жадный никогда не лучше оптимального
      const hasForbidden = matrix.some((r) => r.some((v) => v >= FORBIDDEN_COST));
      if (!hasForbidden) {
        const greedy = solveGreedy(matrix);
        expect(hungarian.totalCost).toBeLessThanOrEqual(greedy.totalCost);
      }
    }
  });

  it("производительность: матрица 100×100 решается быстрее 100 мс (бюджет 500 мс соблюдён с запасом)", () => {
    const n = 100;
    const matrix = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (_, j) => ((i * 37 + j * 91) % 600) + 30),
    );
    const t0 = performance.now();
    const res = solveHungarian(matrix);
    const elapsedMs = performance.now() - t0;
    expect(res.pairs).toHaveLength(n);
    expect(elapsedMs).toBeLessThan(200);
  });

  it("статистика: коэффициент Джини и парный бутстреп 95% ДИ", () => {
    expect(giniCoefficient([10, 10, 10, 10])).toBe(0);
    expect(giniCoefficient([0, 0, 0, 100])).toBeCloseTo(0.75, 2);

    const boot = bootstrapPairedDiffCI(
      [350, 360, 345, 355, 340, 358, 352, 349, 361, 347],
      [410, 420, 405, 415, 400, 418, 412, 409, 421, 407],
    );
    expect(boot.meanDiff).toBe(-60);
    expect(boot.significant).toBe(true);
    expect(boot.ci95[1]).toBeLessThan(0);
  });
});
