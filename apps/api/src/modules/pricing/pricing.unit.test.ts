import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { resolveEtaFactor, type TimeFactorRule } from "./eta-factor";
import { calculateFare, type TariffSpec } from "./fare-calculator";

const TEXTBOOK_RUB_TARIFF: TariffSpec = {
  id: "019ac000-0000-7000-8000-000000000999",
  vehicleClass: "econom",
  title: "Эконом",
  seats: 4,
  version: 1,
  currency: "RUB",
  baseFareMinor: 9_900n,
  perKmMinor: 1_200n,
  perMinMinor: 700n,
  minFareMinor: 19_900n,
  roundingStepMinor: 1_000n,
};

const TASHKENT_ECONOM: TariffSpec = {
  id: "019ac000-0000-7000-8000-000000000401",
  vehicleClass: "econom",
  title: "Эконом",
  seats: 4,
  version: 1,
  currency: "UZS",
  baseFareMinor: 500_000n, // 5 000 сум
  perKmMinor: 180_000n, // 1 800 сум/км
  perMinMinor: 45_000n, // 450 сум/мин
  minFareMinor: 1_000_000n, // 10 000 сум
  roundingStepMinor: 50_000n, // шаг 500 сум
};

describe("calculateFare (целочисленная арифметика BigInt, без float)", () => {
  it("эталонный пример из мастер-плана (§3.1-G): 8400 м, 900 с × 1.25 → ровно 33 000 коп. и округление −105 коп.", () => {
    const res = calculateFare({
      tariff: TEXTBOOK_RUB_TARIFF,
      distanceM: 8_400,
      durationS: 900,
      etaFactor: 1.25,
    });

    expect(res.etaS).toBe(1_125);
    expect(res.priceMinor).toBe(33_000);
    expect(res.breakdown.minFareApplied).toBe(false);
    expect(res.breakdown.lines).toEqual([
      { code: "BASE", label: "Подача автомобиля", amountMinor: 9_900 },
      { code: "DISTANCE", label: "Километраж маршрута", amountMinor: 10_080, meta: { distanceM: 8_400 } },
      {
        code: "TIME",
        label: "Время в пути с учётом трафика",
        amountMinor: 13_125,
        meta: { freeFlowDurationS: 900, durationS: 1_125, etaFactor: 1.25 },
      },
      { code: "ROUNDING", label: "Округление суммы", amountMinor: -105 },
    ]);
    const sum = res.breakdown.lines.reduce((acc, l) => acc + l.amountMinor, 0);
    expect(sum).toBe(res.breakdown.totalMinor);
  });

  it("короткая поездка (300 м, 60 с) включает доплату до минимальной стоимости (minFareApplied: true)", () => {
    const res = calculateFare({
      tariff: TASHKENT_ECONOM,
      distanceM: 300,
      durationS: 60,
      etaFactor: 1.0,
    });

    expect(res.breakdown.minFareApplied).toBe(true);
    expect(res.priceMinor).toBe(1_000_000); // 10 000 сум
    expect(res.breakdown.lines.some((l) => l.code === "MIN_FARE_TOPUP")).toBe(true);
    expect(res.breakdown.lines.reduce((acc, l) => acc + l.amountMinor, 0)).toBe(res.priceMinor);
  });

  it("добавляет доплату аэропорта Ташкента и пригородную надбавку +25% к пробегу", () => {
    const res = calculateFare({
      tariff: TASHKENT_ECONOM,
      distanceM: 10_000,
      durationS: 900,
      etaFactor: 1.0,
      zoneSurcharges: [{ id: "airport", name: "Аэропорт Ташкент", amountMinor: 500_000n }],
      dropoffOutsideServiceArea: true,
    });

    expect(res.breakdown.lines.find((l) => l.code === "ZONE_SURCHARGE")?.amountMinor).toBe(500_000);
    expect(res.breakdown.lines.find((l) => l.code === "SUBURBAN")?.amountMinor).toBe(450_000); // 25% от 1 800 000
    expect(res.breakdown.lines.reduce((acc, l) => acc + l.amountMinor, 0)).toBe(res.priceMinor);
  });

  it("property-based (fast-check, 1000 случайных входов): сумма всех строк breakdown ВСЕГДА строго равна totalMinor и кратна шагу", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5_000_000 }), // baseFareMinor
        fc.integer({ min: 0, max: 1_000_000 }), // perKmMinor
        fc.integer({ min: 0, max: 500_000 }), // perMinMinor
        fc.integer({ min: 0, max: 10_000_000 }), // minFareMinor
        fc.integer({ min: 1, max: 100_000 }), // roundingStepMinor
        fc.integer({ min: 0, max: 150_000 }), // distanceM
        fc.integer({ min: 0, max: 14_400 }), // durationS
        fc.integer({ min: 50, max: 300 }), // etaFactor * 100
        fc.integer({ min: 0, max: 2_000_000 }), // surcharge
        fc.boolean(), // dropoffOutsideServiceArea
        (base, perKm, perMin, minFare, step, distM, durS, factorPct, surcharge, suburban) => {
          const tariff: TariffSpec = {
            id: "019ac000-0000-7000-8000-000000000001",
            vehicleClass: "econom",
            title: "Эконом",
            seats: 4,
            version: 1,
            currency: "UZS",
            baseFareMinor: BigInt(base),
            perKmMinor: BigInt(perKm),
            perMinMinor: BigInt(perMin),
            minFareMinor: BigInt(minFare),
            roundingStepMinor: BigInt(step),
          };

          const res = calculateFare({
            tariff,
            distanceM: distM,
            durationS: durS,
            etaFactor: factorPct / 100,
            zoneSurcharges: surcharge > 0 ? [{ id: "z1", name: "Зона", amountMinor: BigInt(surcharge) }] : [],
            dropoffOutsideServiceArea: suburban,
          });

          const sumLines = res.breakdown.lines.reduce((acc, l) => acc + l.amountMinor, 0);
          expect(sumLines).toBe(res.breakdown.totalMinor);
          expect(res.priceMinor).toBe(res.breakdown.totalMinor);
          expect(res.priceMinor % step).toBe(0);
          expect(res.priceMinor).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 1_000 },
    );
  });
});

describe("resolveEtaFactor (локальное время Asia/Tashkent, интервалы через полночь)", () => {
  const rules: TimeFactorRule[] = [
    {
      id: "morning",
      daysMask: 31,
      startLocal: "07:30",
      endLocal: "10:30",
      etaFactor: 1.35,
      priority: 20,
      label: "Утро",
    },
    {
      id: "evening",
      daysMask: 31,
      startLocal: "17:00",
      endLocal: "20:00",
      etaFactor: 1.4,
      priority: 20,
      label: "Вечер",
    },
    { id: "night", daysMask: 127, startLocal: "22:30", endLocal: "06:00", etaFactor: 0.9, priority: 15, label: "Ночь" },
  ];

  it("будний день 09:00 по Ташкенту (04:00 UTC) → коэффициент 1.35 независимо от TZ сервера", () => {
    // Вторник 2026-12-15 04:00:00Z = 09:00:00 в Asia/Tashkent (UTC+5)
    const r = resolveEtaFactor(rules, new Date("2026-12-15T04:00:00.000Z"), "Asia/Tashkent");
    expect(r.localTime).toBe("09:00:00");
    expect(r.localWeekday).toBe(1); // Вторник
    expect(r.etaFactor).toBe(1.35);
  });

  it("интервал через полночь (22:30–06:00): срабатывает и в 23:30 вечера, и в 02:15 ночи", () => {
    // 18:30 UTC = 23:30 Ташкент; 21:15 UTC = 02:15 следующего дня по Ташкенту
    const lateEvening = resolveEtaFactor(rules, new Date("2026-12-15T18:30:00.000Z"), "Asia/Tashkent");
    expect(lateEvening.localTime).toBe("23:30:00");
    expect(lateEvening.etaFactor).toBe(0.9);

    const afterMidnight = resolveEtaFactor(rules, new Date("2026-12-15T21:15:00.000Z"), "Asia/Tashkent");
    expect(afterMidnight.localTime).toBe("02:15:00");
    expect(afterMidnight.etaFactor).toBe(0.9);
  });

  it("вне особых интервалов возвращает нейтральный коэффициент 1.0", () => {
    // 08:00 UTC = 13:00 Ташкент (обед буднего дня)
    const midday = resolveEtaFactor(rules, new Date("2026-12-15T08:00:00.000Z"), "Asia/Tashkent");
    expect(midday.etaFactor).toBe(1.0);
    expect(midday.label).toBeNull();
  });
});
