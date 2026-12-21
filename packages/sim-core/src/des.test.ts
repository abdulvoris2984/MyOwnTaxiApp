import { describe, expect, it } from "vitest";
import { DES_SCENARIOS, runDesSimulation, runPairedDesExperiment } from "./des";
import { deriveAgentRng, driverAcceptProbability, generateNonHomogeneousPoisson } from "./poisson";
import { SeededRng } from "./prng";

describe("Фаза 13: DES, Пуассон с прореживанием и независимые потоки ГПСЧ", () => {
  it("одинаковый seed даёт побайтно идентичный отчёт DES (100% детерминизм)", () => {
    const a = runDesSimulation({ scenario: "stadium", strategy: "batch_hungarian", seed: 777, durationS: 1200 });
    const b = runDesSimulation({ scenario: "stadium", strategy: "batch_hungarian", seed: 777, durationS: 1200 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.totalOrders).toBeGreaterThan(50);
    expect(a.assignedOrders).toBeGreaterThan(20);
  });

  it("независимые потоки агентов: добавление нового водителя не меняет случайные числа существующих", () => {
    const r1 = deriveAgentRng(100, "driver-1");
    const r2 = deriveAgentRng(100, "driver-2");
    const seq1 = [r1.next(), r1.next(), r1.next()];
    // Создаём 100 других агентов до повторного чтения driver-1
    for (let i = 3; i < 103; i++) deriveAgentRng(100, `driver-${i}`).next();
    const r1Again = deriveAgentRng(100, "driver-1");
    expect([r1Again.next(), r1Again.next(), r1Again.next()]).toEqual(seq1);
    expect(r2.next()).not.toBe(seq1[0]);
  });

  it("неоднородный Пуассон (прореживание Льюиса–Шедлера) даёт всплеск в пиковом окне", () => {
    const rng = new SeededRng(42);
    const arrivals = generateNonHomogeneousPoisson(1200, 0.5, (t) => (t >= 600 && t < 900 ? 0.5 : 0.05), rng);
    const inQuiet = arrivals.filter((t) => t < 300).length;
    const inSpike = arrivals.filter((t) => t >= 600 && t < 900).length;
    expect(inSpike).toBeGreaterThan(inQuiet * 4);
    expect(driverAcceptProbability(120, 2_000_000)).toBeGreaterThan(driverAcceptProbability(900, 1_000_000));
  });

  it("парный эксперимент на 8 зёрнах сравнивает sequential, batch_greedy и batch_hungarian + считает 95% ДИ", () => {
    const report = runPairedDesExperiment("stadium", [1, 2, 3, 4, 5, 6, 7, 8], 1200);
    expect(Object.keys(DES_SCENARIOS)).toHaveLength(5);
    expect(report.strategies.batch_hungarian.meanAssignedRate).toBeGreaterThan(0.15);
    expect(report.strategies.batch_hungarian.meanGini).toBeGreaterThanOrEqual(0);
    expect(report.strategies.batch_hungarian.meanGini).toBeLessThanOrEqual(1);
    expect(report.hungarianVsSequentialEtaDiffCI.lower).toBeLessThanOrEqual(
      report.hungarianVsSequentialEtaDiffCI.upper,
    );
    const normalRun = runDesSimulation({ scenario: "normal", strategy: "batch_hungarian", seed: 42, durationS: 1200 });
    expect(normalRun.assignedRate).toBeGreaterThan(report.strategies.batch_hungarian.meanAssignedRate);
  });

  it("сценарий osrm_outage фиксирует отказы во время падения OSRM", () => {
    const res = runDesSimulation({ scenario: "osrm_outage", strategy: "sequential", seed: 12, durationS: 1800 });
    expect(res.outageRejectedOrders).toBeGreaterThan(10);
  });
});
