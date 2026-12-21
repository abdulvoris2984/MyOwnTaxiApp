import type { BreakdownLine, FareBreakdown } from "@taxi/contracts";

export type TariffSpec = {
  id: string;
  vehicleClass: string;
  title: string;
  seats: number;
  version: number;
  currency: string;
  baseFareMinor: bigint;
  perKmMinor: bigint;
  perMinMinor: bigint;
  minFareMinor: bigint;
  roundingStepMinor: bigint;
};

export type MatchedZoneSurcharge = {
  id: string;
  name: string;
  amountMinor: bigint;
};

export type FareCalculationInput = {
  tariff: TariffSpec;
  /** Длина маршрута в целых метрах */
  distanceM: number;
  /** Свободное время маршрута из OSRM в целых секундах (free-flow) */
  durationS: number;
  /** Коэффициент времени в пути (например, 1.35 в утренний час пик) */
  etaFactor: number;
  /** Сработавшие геозоны фиксированных доплат (аэропорт, вокзал) */
  zoneSurcharges?: readonly MatchedZoneSurcharge[];
  /** Выезд за пределы полигона зоны обслуживания (+25 % к компоненте пробега, ADR 0017) */
  dropoffOutsideServiceArea?: boolean;
  /** Коэффициент динамического спроса (Фаза 11, по умолчанию 1.0). Доплаты зон НЕ умножаются. */
  surgeMultiplier?: number;
};

export type FareCalculationResult = {
  priceMinor: number;
  etaS: number;
  breakdown: FareBreakdown;
};

/**
 * Целочисленное деление неотрицательных bigint с округлением «половина вверх» (half-up):
 *   round(num / den) = floor((num + floor(den / 2)) / den), а для чётного den ровно 0.5 идёт вверх: (2*num + den) / (2*den).
 * НИКАКИХ float — точность до 1 тийина / 1 копейки на любых суммах!
 */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error("Знаменатель должен быть положительным");
  if (numerator <= 0n) return 0n;
  return (2n * numerator + denominator) / (2n * denominator);
}

/** Округление неотрицательной суммы до ближайшего шага step по правилу «половина вверх». */
export function roundToStepHalfUp(amount: bigint, step: bigint): bigint {
  if (step <= 1n) return amount;
  return divRoundHalfUp(amount, step) * step;
}

function toSafeNumber(value: bigint): number {
  const num = Number(value);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Денежная сумма вышла за пределы безопасного целого JSON: ${value.toString()}`);
  }
  return num;
}

/**
 * Чистый калькулятор предварительной цены (upfront pricing v1) без единого обращения к БД или сети.
 *
 * Гарантирует строгий бухгалтерский инвариант:
 *   сумма amountMinor ВСЕХ строк breakdown.lines === breakdown.totalMinor === priceMinor.
 */
export function calculateFare(input: FareCalculationInput): FareCalculationResult {
  const { tariff } = input;
  const distM = BigInt(Math.max(0, Math.round(input.distanceM)));
  const durS = BigInt(Math.max(0, Math.round(input.durationS)));
  // Переводим коэффициент (например, 1.25 или 1.35) в сотые доли (basis points 125 / 135)
  const factorHundredths = BigInt(Math.max(50, Math.round(input.etaFactor * 100)));

  const etaSBig = divRoundHalfUp(durS * factorHundredths, 100n);
  const baseMinor = tariff.baseFareMinor;
  const distanceMinor = divRoundHalfUp(tariff.perKmMinor * distM, 1000n);
  const timeMinor = divRoundHalfUp(tariff.perMinMinor * etaSBig, 60n);

  const lines: BreakdownLine[] = [
    {
      code: "BASE",
      label: "Подача автомобиля",
      amountMinor: toSafeNumber(baseMinor),
    },
    {
      code: "DISTANCE",
      label: "Километраж маршрута",
      amountMinor: toSafeNumber(distanceMinor),
      meta: { distanceM: toSafeNumber(distM) },
    },
    {
      code: "TIME",
      label: "Время в пути с учётом трафика",
      amountMinor: toSafeNumber(timeMinor),
      meta: {
        freeFlowDurationS: toSafeNumber(durS),
        durationS: toSafeNumber(etaSBig),
        etaFactor: Number(factorHundredths) / 100,
      },
    },
  ];

  let runningMinor = baseMinor + distanceMinor + timeMinor;
  let minFareApplied = false;

  if (runningMinor < tariff.minFareMinor) {
    const topup = tariff.minFareMinor - runningMinor;
    minFareApplied = true;
    lines.push({
      code: "MIN_FARE_TOPUP",
      label: "Доплата до минимальной стоимости поездки",
      amountMinor: toSafeNumber(topup),
    });
    runningMinor = tariff.minFareMinor;
  }

  if (input.dropoffOutsideServiceArea && distanceMinor > 0n) {
    const suburbanMinor = divRoundHalfUp(distanceMinor * 25n, 100n);
    if (suburbanMinor > 0n) {
      lines.push({
        code: "SUBURBAN",
        label: "Выезд за границу городской зоны (+25% к пробегу)",
        amountMinor: toSafeNumber(suburbanMinor),
      });
      runningMinor += suburbanMinor;
    }
  }

  const surgeHundredths = BigInt(Math.max(100, Math.round((input.surgeMultiplier ?? 1) * 100)));
  if (surgeHundredths > 100n) {
    const surgeExtra = divRoundHalfUp(runningMinor * (surgeHundredths - 100n), 100n);
    if (surgeExtra > 0n) {
      const mLabel = (Number(surgeHundredths) / 100).toFixed(1);
      lines.push({
        code: "SURGE",
        label: `Повышенный спрос (×${mLabel})`,
        amountMinor: toSafeNumber(surgeExtra),
        meta: { multiplier: Number(surgeHundredths) / 100 },
      });
      runningMinor += surgeExtra;
    }
  }

  for (const z of input.zoneSurcharges ?? []) {
    if (z.amountMinor <= 0n) continue;
    lines.push({
      code: "ZONE_SURCHARGE",
      label: `Доплата зоны: ${z.name}`,
      amountMinor: toSafeNumber(z.amountMinor),
      meta: { zoneId: z.id },
    });
    runningMinor += z.amountMinor;
  }

  const roundedMinor = roundToStepHalfUp(runningMinor, tariff.roundingStepMinor);
  const roundingDelta = roundedMinor - runningMinor;
  if (roundingDelta !== 0n) {
    lines.push({
      code: "ROUNDING",
      label: "Округление суммы",
      amountMinor: toSafeNumber(roundingDelta),
    });
  }

  const totalMinor = toSafeNumber(roundedMinor);
  return {
    priceMinor: totalMinor,
    etaS: toSafeNumber(etaSBig),
    breakdown: {
      lines,
      minFareApplied,
      totalMinor,
    },
  };
}
