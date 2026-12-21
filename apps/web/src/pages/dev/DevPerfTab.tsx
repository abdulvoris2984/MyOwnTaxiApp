import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { apiRequest } from "../../api/client";
import { useToasts } from "../../stores/toasts";

const ClockStateSchema = z.object({
  mode: z.enum(["system", "sim"]),
  speed: z.number(),
  paused: z.boolean(),
  nowIso: z.string(),
});

const PerfSummarySchema = z.object({
  ts: z.string(),
  uptimeS: z.number(),
  eventLoopLagP99Ms: z.number(),
  memoryMb: z.object({ rss: z.number(), heapUsed: z.number(), heapTotal: z.number() }),
  postgres: z.object({ activeConnections: z.number(), ordersCount: z.number(), batchesCount: z.number() }),
  redis: z.object({ keysCount: z.number(), usedMemoryBytes: z.number() }),
  outbox: z.object({ pending: z.number(), oldestPendingAgeS: z.number().nullable(), paused: z.boolean() }),
});

const DesResponseSchema = z.object({
  runId: z.string(),
  tookMs: z.number(),
  scenarioTitle: z.string(),
  report: z.object({
    scenario: z.string(),
    durationS: z.number(),
    strategies: z.record(
      z.string(),
      z.object({
        meanAssignedRate: z.number(),
        meanPickupEtaS: z.number(),
        meanP95EtaS: z.number(),
        meanGini: z.number(),
      }),
    ),
    hungarianVsSequentialEtaDiffCI: z.object({ mean: z.number(), lower: z.number(), upper: z.number() }),
    hungarianVsGreedyEtaDiffCI: z.object({ mean: z.number(), lower: z.number(), upper: z.number() }),
  }),
});

export function DevPerfTab() {
  const qc = useQueryClient();
  const pushToast = useToasts((s) => s.push);
  const [scenario, setScenario] = useState<"normal" | "rush_hour" | "stadium" | "rainy_friday" | "osrm_outage">(
    "stadium",
  );
  const [seedsCount, setSeedsCount] = useState(6);

  const clock = useQuery({
    queryKey: ["dev", "clock"],
    queryFn: () => apiRequest("/api/v1/dev/clock", { schema: ClockStateSchema }),
    refetchInterval: 3_000,
  });

  const perf = useQuery({
    queryKey: ["dev", "perf", "summary"],
    queryFn: () => apiRequest("/api/v1/dev/perf/summary", { schema: PerfSummarySchema }),
    refetchInterval: 4_000,
  });

  const setClock = useMutation({
    mutationFn: (body: { mode?: "system" | "sim"; speed?: number; paused?: boolean }) =>
      apiRequest("/api/v1/dev/clock", { method: "PUT", body, schema: ClockStateSchema }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dev", "clock"] });
    },
    onError: (e: Error) => pushToast({ kind: "error", title: e.message }),
  });

  const runDes = useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/dev/sim/des", {
        method: "POST",
        body: { scenario, seedsCount, durationS: 1200, baseSeed: 100 },
        schema: DesResponseSchema,
      }),
    onSuccess: (d) => pushToast({ kind: "info", title: `DES готов за ${d.tookMs} мс (${d.scenarioTitle})` }),
    onError: (e: Error) => pushToast({ kind: "error", title: e.message }),
  });

  const p = perf.data;
  const c = clock.data;
  const des = runDes.data;

  return (
    <div className="list" style={{ marginTop: "var(--space-3)" }}>
      <div className="grid">
        <div className="card list">
          <div className="card__head">Виртуальные часы (SimClock / TIME_SCALE)</div>
          {c && (
            <>
              <div className="mono" style={{ fontSize: 16 }}>
                {new Date(c.nowIso).toLocaleString("ru-RU")} · режим: <strong>{c.mode}</strong> · ×{c.speed}{" "}
                {c.paused ? "(ПАУЗА)" : ""}
              </div>
              <div className="row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-start" }}>
                <button type="button" className="btn" onClick={() => setClock.mutate({ mode: "system" })}>
                  Реальные (×1)
                </button>
                {[5, 10, 20].map((sp) => (
                  <button
                    key={sp}
                    type="button"
                    className={`btn ${c.mode === "sim" && c.speed === sp ? "btn--accent" : ""}`}
                    onClick={() => setClock.mutate({ mode: "sim", speed: sp, paused: false })}
                  >
                    ×{sp}
                  </button>
                ))}
                <button
                  type="button"
                  className="btn"
                  onClick={() => setClock.mutate({ mode: "sim", paused: !c.paused })}
                >
                  {c.paused ? "▶ Продолжить" : "⏸ Пауза"}
                </button>
              </div>
            </>
          )}
        </div>

        <div className="card list">
          <div className="card__head">Профиль производительности рантайма</div>
          {p ? (
            <>
              <div className="mono muted">
                Event loop p99: <strong>{p.eventLoopLagP99Ms} мс</strong> · uptime: {p.uptimeS} с
              </div>
              <div className="mono muted">
                Память RSS: <strong>{p.memoryMb.rss} МБ</strong> · heap: {p.memoryMb.heapUsed}/{p.memoryMb.heapTotal} МБ
              </div>
              <div className="mono muted">
                PG conns: <strong>{p.postgres.activeConnections}</strong> · заказов: {p.postgres.ordersCount} · батчей:{" "}
                {p.postgres.batchesCount}
              </div>
              <div className="mono muted">
                Redis: {p.redis.keysCount} ключей ({Math.round(p.redis.usedMemoryBytes / 1024)} КБ) · Outbox pending:{" "}
                {p.outbox.pending}
              </div>
            </>
          ) : (
            <div className="muted">Загружаю метрики…</div>
          )}
        </div>
      </div>

      <div className="card list">
        <div className="card__head">Офлайн-симуляция города (DES) — парный эксперимент стратегий</div>
        <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "flex-start" }}>
          <select
            className="input"
            style={{ maxWidth: 240 }}
            value={scenario}
            onChange={(e) => setScenario(e.target.value as typeof scenario)}
          >
            <option value="normal">Обычный день</option>
            <option value="rush_hour">Вечерний час пик</option>
            <option value="stadium">Стадион (всплеск ×3.5)</option>
            <option value="rainy_friday">Дождливая пятница</option>
            <option value="osrm_outage">Отказ OSRM (10 мин)</option>
          </select>
          <input
            type="number"
            className="input mono"
            style={{ maxWidth: 110 }}
            min={2}
            max={30}
            value={seedsCount}
            onChange={(e) => setSeedsCount(Number(e.target.value))}
          />
          <button type="button" className="btn btn--accent" disabled={runDes.isPending} onClick={() => runDes.mutate()}>
            {runDes.isPending ? "Считаю DES…" : "Запустить парный DES"}
          </button>
        </div>

        {des && (
          <div className="list" style={{ gap: 8 }}>
            <div className="muted mono">
              {des.scenarioTitle} · время расчёта: <strong>{des.tookMs} мс</strong> · 95% ДИ (Hungarian vs Sequential
              ETA):{" "}
              <strong>
                {des.report.hungarianVsSequentialEtaDiffCI.mean} с [{des.report.hungarianVsSequentialEtaDiffCI.lower};{" "}
                {des.report.hungarianVsSequentialEtaDiffCI.upper}]
              </strong>
            </div>
            <table className="table mono" style={{ width: "100%", fontSize: 12 }}>
              <thead>
                <tr>
                  <th>Стратегия</th>
                  <th>Назначено</th>
                  <th>Средний ETA (с)</th>
                  <th>p95 ETA (с)</th>
                  <th>Джини заработка</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(des.report.strategies).map(([name, st]) => (
                  <tr key={name}>
                    <td>{name}</td>
                    <td>{Math.round(st.meanAssignedRate * 100)}%</td>
                    <td>{st.meanPickupEtaS}</td>
                    <td>{st.meanP95EtaS}</td>
                    <td>{st.meanGini}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
