/**
 * Нагрузочный тест (Фаза 13): сравнение открытой модели нагрузки (arrival rate,
 * без coordinated omission) и закрытой модели (фиксированное число VU) + закон Литтла.
 *
 * Запуск: node scripts/load/http-bench.mjs --url=http://127.0.0.1:3000/api/v1/meta --rps=40 --duration=10
 */

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "true"];
  }),
);

const url = String(args.url ?? "http://127.0.0.1:3000/api/v1/meta");
const targetRps = Math.max(1, Number(args.rps ?? 30));
const durationS = Math.max(2, Number(args.duration ?? 5));
const sloP95Ms = Number(args.sloP95 ?? 150);
const mode = String(args.mode ?? "open"); // open | closed

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

async function runOpenModel() {
  const latencies = [];
  let errors = 0;
  const inFlight = new Set();
  const intervalMs = 1000 / targetRps;
  const endAt = performance.now() + durationS * 1000;
  let scheduled = performance.now();

  while (performance.now() < endAt) {
    const now = performance.now();
    if (now < scheduled) {
      await new Promise((r) => setTimeout(r, Math.min(10, scheduled - now)));
      continue;
    }
    const intendedStart = scheduled;
    scheduled += intervalMs;
    const p = fetch(url)
      .then((res) => {
        if (!res.ok) errors += 1;
        return res.arrayBuffer();
      })
      .then(() => {
        // Измеряем от запланированного времени (открытая модель без coordinated omission!)
        latencies.push(performance.now() - intendedStart);
      })
      .catch(() => {
        errors += 1;
      })
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  }
  await Promise.allSettled([...inFlight]);
  return { latencies, errors };
}

async function runClosedModel(vus = 8) {
  const latencies = [];
  let errors = 0;
  const endAt = performance.now() + durationS * 1000;
  const worker = async () => {
    while (performance.now() < endAt) {
      const t0 = performance.now();
      try {
        const res = await fetch(url);
        if (!res.ok) errors += 1;
        await res.arrayBuffer();
        latencies.push(performance.now() - t0);
      } catch {
        errors += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: vus }, () => worker()));
  return { latencies, errors };
}

const tStart = performance.now();
const { latencies, errors } = mode === "closed" ? await runClosedModel(Number(args.vus ?? 8)) : await runOpenModel();
const elapsedS = (performance.now() - tStart) / 1000;

latencies.sort((a, b) => a - b);
const total = latencies.length + errors;
const achievedRps = Math.round((total / elapsedS) * 10) / 10;
const meanMs = latencies.length > 0 ? latencies.reduce((s, v) => s + v, 0) / latencies.length : 0;
const p50 = percentile(latencies, 50);
const p95 = percentile(latencies, 95);
const p99 = percentile(latencies, 99);
const errorRate = total > 0 ? errors / total : 0;
const littleL = Math.round(achievedRps * (meanMs / 1000) * 100) / 100;
const passed = p95 <= sloP95Ms && errorRate < 0.01;

const report = {
  url,
  mode,
  targetRps,
  durationS,
  totalRequests: total,
  achievedRps,
  errors,
  errorRate: Math.round(errorRate * 10000) / 10000,
  latencyMs: { mean: Math.round(meanMs * 100) / 100, p50, p95, p99, max: latencies[latencies.length - 1] ?? 0 },
  littlesLawConcurrencyL: littleL,
  slo: { p95TargetMs: sloP95Ms, passed },
};

console.log(JSON.stringify(report, null, 2));
if (!passed) process.exitCode = 1;
