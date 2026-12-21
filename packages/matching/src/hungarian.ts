export const FORBIDDEN_COST = 1e9;

export type AssignmentPair = {
  row: number;
  col: number;
  cost: number;
};

export type AssignmentResult = {
  /** Массив назначенных пар (исключая фиктивные и запрещённые >= FORBIDDEN_COST / 2). */
  pairs: AssignmentPair[];
  /** Суммарная стоимость назначенных реальных пар. */
  totalCost: number;
  /** Полное значение целевой функции (включая штрафы за неназначенные строки). */
  objectiveValue: number;
};

/**
 * Собственная реализация венгерского алгоритма (Кун — Манкрес) с потенциалами u/v за O(n² · m).
 * Решает задачу минимального назначения для любой прямоугольной матрицы n × m.
 * Если n > m, матрица автоматически транспонируется.
 */
export function solveHungarian(costMatrix: readonly (readonly number[])[]): AssignmentResult {
  const rows = costMatrix.length;
  const cols = rows > 0 ? (costMatrix[0]?.length ?? 0) : 0;
  if (rows === 0 || cols === 0) {
    return { pairs: [], totalCost: 0, objectiveValue: 0 };
  }

  const transposed = rows > cols;
  const n = transposed ? cols : rows;
  const m = transposed ? rows : cols;

  // 1-индексированная матрица n × m (n <= m)
  const a: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    const aRow = a[i] as number[];
    for (let j = 1; j <= m; j++) {
      const val = transposed
        ? (costMatrix[j - 1]?.[i - 1] ?? FORBIDDEN_COST)
        : (costMatrix[i - 1]?.[j - 1] ?? FORBIDDEN_COST);
      aRow[j] = Number.isFinite(val) ? val : FORBIDDEN_COST;
    }
  }

  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const p = new Int32Array(m + 1); // p[j] = строка, назначенная столбцу j
  const way = new Int32Array(m + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(m + 1);
    minv.fill(Number.POSITIVE_INFINITY);
    const used = new Uint8Array(m + 1);

    do {
      used[j0] = 1;
      const i0 = p[j0] ?? 0;
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      const aRow = a[i0] as number[];

      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = (aRow[j] ?? FORBIDDEN_COST) - (u[i0] ?? 0) - (v[j] ?? 0);
        if (cur < (minv[j] ?? Number.POSITIVE_INFINITY)) {
          minv[j] = cur;
          way[j] = j0;
        }
        if ((minv[j] ?? Number.POSITIVE_INFINITY) < delta) {
          delta = minv[j] ?? Number.POSITIVE_INFINITY;
          j1 = j;
        }
      }

      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          const pj = p[j] ?? 0;
          u[pj] = (u[pj] ?? 0) + delta;
          v[j] = (v[j] ?? 0) - delta;
        } else {
          minv[j] = (minv[j] ?? 0) - delta;
        }
      }
      j0 = j1;
    } while ((p[j0] ?? 0) !== 0);

    do {
      const j1 = way[j0] ?? 0;
      p[j0] = p[j1] ?? 0;
      j0 = j1;
    } while (j0 !== 0);
  }

  const pairs: AssignmentPair[] = [];
  let totalCost = 0;
  let objectiveValue = 0;

  for (let j = 1; j <= m; j++) {
    const i = p[j] ?? 0;
    if (i <= 0) continue;
    const origRow = transposed ? j - 1 : i - 1;
    const origCol = transposed ? i - 1 : j - 1;
    const c = costMatrix[origRow]?.[origCol] ?? FORBIDDEN_COST;
    objectiveValue += c;
    if (c < FORBIDDEN_COST / 2) {
      pairs.push({ row: origRow, col: origCol, cost: c });
      totalCost += c;
    }
  }

  pairs.sort((x, y) => x.row - y.row);
  return { pairs, totalCost, objectiveValue };
}

/**
 * Решение батча с фиктивными столбцами «остаться без водителя в этом раунде» (§12.1-C):
 * у каждого заказа `i` свой штраф `unmatchedPenalties[i] = base + w_wait * waitedS`.
 * Чем дольше заказ ждёт, тем дороже оставить его без машины — голодание (starvation) устраняется.
 */
export function solveBatchWithUnmatchedPenalty(
  costMatrix: readonly (readonly number[])[],
  unmatchedPenalties: readonly number[],
): AssignmentResult {
  const numOrders = costMatrix.length;
  const numDrivers = numOrders > 0 ? (costMatrix[0]?.length ?? 0) : 0;
  if (numOrders === 0 || numDrivers === 0) {
    return { pairs: [], totalCost: 0, objectiveValue: unmatchedPenalties.reduce((s, x) => s + x, 0) };
  }

  // Добавляем numOrders фиктивных столбцов: заказ i может выбрать свой фиктивный столбец (numDrivers + i) со штрафом unmatchedPenalties[i]
  const augmented: number[][] = costMatrix.map((row, i) => {
    const extended = new Array<number>(numDrivers + numOrders).fill(FORBIDDEN_COST);
    for (let j = 0; j < numDrivers; j++) {
      extended[j] = row[j] ?? FORBIDDEN_COST;
    }
    extended[numDrivers + i] = unmatchedPenalties[i] ?? FORBIDDEN_COST / 4;
    return extended;
  });

  const raw = solveHungarian(augmented);
  const realPairs = raw.pairs.filter((p) => p.col < numDrivers);
  const totalCost = realPairs.reduce((s, p) => s + p.cost, 0);
  return { pairs: realPairs, totalCost, objectiveValue: raw.objectiveValue };
}

/**
 * Жадный батч (база для сравнения и fallback при превышении бюджета времени):
 * сортирует все допустимые пары по стоимости и берёт по очереди, пока обе стороны свободны. O(E log E).
 */
export function solveGreedy(
  costMatrix: readonly (readonly number[])[],
  maxAllowedCost = FORBIDDEN_COST / 2,
): AssignmentResult {
  const candidates: AssignmentPair[] = [];
  for (let i = 0; i < costMatrix.length; i++) {
    const row = costMatrix[i];
    if (!row) continue;
    for (let j = 0; j < row.length; j++) {
      const c = row[j] ?? FORBIDDEN_COST;
      if (Number.isFinite(c) && c < maxAllowedCost) {
        candidates.push({ row: i, col: j, cost: c });
      }
    }
  }
  candidates.sort((a, b) => a.cost - b.cost || a.row - b.row || a.col - b.col);

  const usedRows = new Set<number>();
  const usedCols = new Set<number>();
  const pairs: AssignmentPair[] = [];
  let totalCost = 0;

  for (const cand of candidates) {
    if (usedRows.has(cand.row) || usedCols.has(cand.col)) continue;
    usedRows.add(cand.row);
    usedCols.add(cand.col);
    pairs.push(cand);
    totalCost += cand.cost;
  }

  pairs.sort((x, y) => x.row - y.row);
  return { pairs, totalCost, objectiveValue: totalCost };
}
