import { describe, expect, it } from "vitest";
import { computeBayesianRating, computeCommissionSplit, computePromoDiscount, finalizeFare } from "./final-fare";

describe("Фаза 10 (unit): финальная цена в BigInt, комиссия, промокоды и байесовский рейтинг", () => {
  it("фиксированная цена + платное ожидание + округление сохраняют инвариант SUM(lines) === finalMinor", () => {
    const out = finalizeFare({
      upfrontMinor: 1_500_000n, // 15 000 сум
      waitingPaidS: 95,
      waitingPerMinMinor: 70_000n, // 700 сум/мин -> floor(95 * 70000 / 60) = 110 833 тийинов
      plannedDistanceM: 5000,
      actualDistanceM: 5100,
      completedFarFromDropoff: false,
      completeReason: null,
    });
    const sum = out.lines.reduce((acc, l) => acc + BigInt(l.amountMinor), 0n);
    expect(sum).toBe(out.finalMinor);
    expect(out.finalMinor % 100n).toBe(0n);
    expect(out.finalMinor).toBe(1_610_800n); // 16 108 сум
    expect(out.flags).toEqual([]);
  });

  it("объезд водителя > 25% НЕ увеличивает цену пассажира, но ставит флаг detour_suspected", () => {
    const out = finalizeFare({
      upfrontMinor: 1_500_000n,
      waitingPaidS: 0,
      plannedDistanceM: 4000,
      actualDistanceM: 6000,
      completedFarFromDropoff: false,
      completeReason: null,
    });
    expect(out.finalMinor).toBe(1_500_000n);
    expect(out.flags).toContain("detour_suspected");
  });

  it("ранняя высадка по просьбе пассажира пропорционально снижает цену", () => {
    const out = finalizeFare({
      upfrontMinor: 2_000_000n,
      waitingPaidS: 0,
      plannedDistanceM: 10_000,
      actualDistanceM: 5_000,
      completedFarFromDropoff: true,
      completeReason: "passenger_requested_early",
    });
    expect(out.finalMinor).toBe(1_000_000n);
    expect(out.flags).toContain("early_dropoff_adjusted");
    expect(out.lines.reduce((acc, l) => acc + BigInt(l.amountMinor), 0n)).toBe(out.finalMinor);
  });

  it("комиссия 20% детерминированно отдаёт «лишний тийин» водителю (commission + driver === gross)", () => {
    const split = computeCommissionSplit(10_003n, 2000);
    expect(split.commissionMinor + split.driverMinor).toBe(10_003n);
    expect(split.commissionMinor).toBe(2000n);
    expect(split.driverMinor).toBe(8003n);
  });

  it("промокод с процентом и потолком корректно ограничивается maxDiscountMinor", () => {
    const d = computePromoDiscount(8_000_000n, {
      kind: "percent",
      value: 2000n, // 20% = 1 600 000
      maxDiscountMinor: 1_000_000n,
    });
    expect(d).toBe(1_000_000n);
  });

  it("байесовский рейтинг: новичок с 1 пятёркой (4.71) ниже опытного водителя с 200 оценками 4.9 (4.88)", () => {
    const rookie = computeBayesianRating([5]);
    const veteran = computeBayesianRating(Array.from({ length: 200 }, (_, i) => (i % 10 === 0 ? 4 : 5)));
    expect(rookie.bayesAvg).toBe(4.71);
    expect(veteran.bayesAvg).toBe(4.88);
    expect(veteran.bayesAvg).toBeGreaterThan(rookie.bayesAvg);
  });
});
