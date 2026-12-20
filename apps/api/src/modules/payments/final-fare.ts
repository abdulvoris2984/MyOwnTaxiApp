import type { FareLineDto } from "@taxi/contracts";

export const FARE_POLICY_VERSION = 1;
export const DEFAULT_COMMISSION_RATE_BP = 2000; // 20.00%
export const DEFAULT_WAITING_PER_MIN_MINOR = 70_000n; // 700 сум/мин = 70 000 тийинов/мин
export const ROUNDING_STEP_MINOR = 100n; // округление до целого сума (100 тийинов), half-up

export type FinalizeFareInput = {
  upfrontMinor: bigint;
  waitingPaidS: number;
  waitingPerMinMinor?: bigint;
  plannedDistanceM: number;
  actualDistanceM: number | null;
  completedFarFromDropoff: boolean;
  completeReason: string | null;
  promoDiscountMinor?: bigint;
};

export type FinalizeFareOutput = {
  upfrontMinor: bigint;
  finalMinor: bigint;
  lines: FareLineDto[];
  flags: string[];
  policyVersion: number;
};

/** Округление half-up до шага (например, 100 тийинов = 1 сум). */
export function roundHalfUp(amount: bigint, step: bigint = ROUNDING_STEP_MINOR): bigint {
  if (step <= 1n) return amount;
  const rem = amount % step;
  if (rem === 0n) return amount;
  const half = step / 2n;
  if (amount >= 0n) {
    return rem >= half ? amount + (step - rem) : amount - rem;
  }
  const absRem = -rem;
  return absRem >= half ? amount - (step - absRem) : amount + absRem;
}

/**
 * Детерминированный чистый расчёт финальной цены (в BigInt тийинах, §10.1-A).
 * Инвариант: сумма всех строк `lines` ВСЕГДА строго равна `finalMinor`.
 */
export function finalizeFare(input: FinalizeFareInput): FinalizeFareOutput {
  const waitingRate = input.waitingPerMinMinor ?? DEFAULT_WAITING_PER_MIN_MINOR;
  const lines: FareLineDto[] = [];
  const flags: string[] = [];

  lines.push({
    code: "UPFRONT",
    label: "Фиксированная стоимость по маршруту",
    amountMinor: Number(input.upfrontMinor),
  });

  let running = input.upfrontMinor;

  // 1. Платное ожидание: floor(waitingPaidS * waitingPerMinMinor / 60)
  if (input.waitingPaidS > 0) {
    const waitingMinor = (BigInt(input.waitingPaidS) * waitingRate) / 60n;
    if (waitingMinor > 0n) {
      running += waitingMinor;
      lines.push({
        code: "WAITING",
        label: `Платное ожидание (${input.waitingPaidS} с)`,
        amountMinor: Number(waitingMinor),
        meta: { paidSeconds: input.waitingPaidS },
      });
    }
  }

  // 2. Анализ фактического пробега (если финализация трека прошла)
  if (input.actualDistanceM === null) {
    flags.push("facts_missing");
  } else if (input.plannedDistanceM > 0) {
    // Ранняя высадка по просьбе пассажира → пропорциональная скидка (не дороже фиксированной)
    if (
      input.completedFarFromDropoff &&
      input.completeReason === "passenger_requested_early" &&
      input.actualDistanceM < input.plannedDistanceM
    ) {
      const ratioBps = BigInt(Math.max(3000, Math.round((input.actualDistanceM / input.plannedDistanceM) * 10000)));
      const recomputed = (input.upfrontMinor * ratioBps) / 10000n;
      const discount = recomputed - input.upfrontMinor; // <= 0
      if (discount < 0n) {
        running += discount;
        flags.push("early_dropoff_adjusted");
        lines.push({
          code: "EARLY_DROPOFF",
          label: "Пересчёт при ранней высадке",
          amountMinor: Number(discount),
          meta: { plannedDistanceM: input.plannedDistanceM, actualDistanceM: input.actualDistanceM },
        });
      }
    } else if (input.actualDistanceM > Math.round(input.plannedDistanceM * 1.25)) {
      // Объезд водителя > 25% без причины → цену НЕ повышаем, ставим флаг качества
      flags.push("detour_suspected");
    }
  }

  // 3. Скидка по промокоду (оплачивается платформой, пассажиру уменьшает payable)
  if (input.promoDiscountMinor && input.promoDiscountMinor > 0n) {
    let applied = input.promoDiscountMinor;
    if (applied > running) applied = running;
    if (applied > 0n) {
      running -= applied;
      lines.push({
        code: "PROMO",
        label: "Скидка по промокоду",
        amountMinor: -Number(applied),
      });
    }
  }

  // 4. Округление до целого сума (100 тийинов) со строкой ROUNDING для сохранения инварианта суммы
  const rounded = roundHalfUp(running, ROUNDING_STEP_MINOR);
  const diff = rounded - running;
  if (diff !== 0n) {
    lines.push({
      code: "ROUNDING",
      label: "Округление",
      amountMinor: Number(diff),
    });
  }

  return {
    upfrontMinor: input.upfrontMinor,
    finalMinor: rounded < 0n ? 0n : rounded,
    lines,
    flags,
    policyVersion: FARE_POLICY_VERSION,
  };
}

/**
 * Расчёт комиссии платформы и доли водителя в базисных пунктах (2000 = 20%).
 * «Лишний тийин» при делении детерминированно остаётся у водителя.
 */
export function computeCommissionSplit(
  grossMinor: bigint,
  rateBp: number = DEFAULT_COMMISSION_RATE_BP,
): { commissionMinor: bigint; driverMinor: bigint } {
  if (grossMinor <= 0n) return { commissionMinor: 0n, driverMinor: 0n };
  const commissionMinor = (grossMinor * BigInt(rateBp)) / 10_000n;
  const driverMinor = grossMinor - commissionMinor;
  return { commissionMinor, driverMinor };
}

/** Расчёт скидки по промокоду в BigInt тийинах. */
export function computePromoDiscount(
  fareMinor: bigint,
  promo: { kind: "fixed" | "percent"; value: bigint; maxDiscountMinor: bigint | null },
): bigint {
  if (fareMinor <= 0n) return 0n;
  let discount = promo.kind === "fixed" ? promo.value : (fareMinor * promo.value) / 10_000n;
  if (promo.maxDiscountMinor !== null && discount > promo.maxDiscountMinor) {
    discount = promo.maxDiscountMinor;
  }
  if (discount > fareMinor) discount = fareMinor;
  return discount;
}

/**
 * Байесовское среднее рейтинга (§10.1-I):
 * `R = (C * m + Σ stars) / (C + n)`, где `m = 4.7` (среднее по платформе), `C = 20` (вес априора).
 */
export function computeBayesianRating(
  starsList: readonly number[],
  priorMean = 4.7,
  priorWeight = 20,
): { count: number; windowAvg: number; bayesAvg: number } {
  const n = starsList.length;
  if (n === 0) {
    return { count: 0, windowAvg: 5.0, bayesAvg: Math.round(priorMean * 100) / 100 };
  }
  const sum = starsList.reduce((acc, s) => acc + s, 0);
  const windowAvg = Math.round((sum / n) * 100) / 100;
  const bayesAvg = Math.round(((priorWeight * priorMean + sum) / (priorWeight + n)) * 100) / 100;
  return { count: n, windowAvg, bayesAvg };
}
