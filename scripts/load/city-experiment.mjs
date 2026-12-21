/**
 * CLI-раннер офлайн-экспериментов DES (Фаза 13):
 * сравнивает sequential, batch_greedy и batch_hungarian на N зёрнах с 95% бутстрэп ДИ и Джини.
 *
 * Запуск: npx tsx scripts/load/city-experiment.mjs stadium 20
 */
import { runPairedDesExperiment } from "../../packages/sim-core/src/index.ts";

const scenario = process.argv[2] ?? "stadium";
const seedsCount = Math.max(3, Math.min(100, Number(process.argv[3] ?? 15)));
const durationS = Math.max(300, Number(process.argv[4] ?? 1800));
const seeds = Array.from({ length: seedsCount }, (_, i) => 100 + i);

const t0 = performance.now();
const report = runPairedDesExperiment(scenario, seeds, durationS);
const tookMs = Math.round(performance.now() - t0);

console.log(JSON.stringify({ tookMs, ...report }, null, 2));
