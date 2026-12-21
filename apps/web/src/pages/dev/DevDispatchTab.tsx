import { useState } from "react";
import {
  useDevDispatchConfig,
  useDevInvariants,
  useDispatchBatches,
  useDispatchMetrics,
  useDispatchSessionInspect,
  useForceReconcile,
  useRunBatchCycle,
  useUpdateDispatchChaos,
  useUpdateDispatchConfig,
} from "../../api/dispatch";

export function DevDispatchTab() {
  const metrics = useDispatchMetrics("1h", true);
  const devState = useDevDispatchConfig(true);
  const updateConfig = useUpdateDispatchConfig();
  const updateChaos = useUpdateDispatchChaos();
  const checkInv = useDevInvariants();
  const reconcile = useForceReconcile();
  const batches = useDispatchBatches(15, true);
  const runBatch = useRunBatchCycle();
  const [orderIdInput, setOrderIdInput] = useState("");
  const [inspectId, setInspectId] = useState<string | null>(null);
  const session = useDispatchSessionInspect(inspectId);

  const cfg = devState.data?.config;
  const chaos = devState.data?.chaos;
  const m = metrics.data;

  return (
    <div className="list" style={{ marginTop: "var(--space-3)" }}>
      <div className="grid">
        <div className="card list">
          <div className="card__head">Метрики диспетчеризации (1 ч)</div>
          {m ? (
            <>
              <div className="muted">
                Сессий: <strong>{m.totalSessions}</strong> · Назначено: <strong>{m.assignedCount}</strong> · Нет машин:{" "}
                <strong>{m.noDriversCount}</strong> ({Math.round(m.noDriversRate * 100)}%)
              </div>
              <div className="muted mono">
                assign p50: {m.assignP50S ?? "—"} с · p95: {m.assignP95S ?? "—"} с · офферов/заказ: {m.offersPerOrder}
              </div>
              <div className="muted mono">
                acceptanceRate: {m.acceptanceRate !== null ? `${Math.round(m.acceptanceRate * 100)}%` : "—"} · avg ETA:{" "}
                {m.avgEtaS ?? "—"} с · fixes сверщика: {m.reconcilerFixes}
              </div>
            </>
          ) : (
            <div className="muted">Загружаю метрики… (нужна роль admin для /admin/dispatch/metrics)</div>
          )}
        </div>

        <div className="card list">
          <div className="card__head">Инварианты и Сверка (Reconciler)</div>
          <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "flex-start" }}>
            <button
              type="button"
              className="btn btn--accent"
              disabled={checkInv.isPending}
              onClick={() => checkInv.mutate()}
            >
              {checkInv.isPending ? "Проверяю…" : "Проверить инварианты"}
            </button>
            <button type="button" className="btn" disabled={reconcile.isPending} onClick={() => reconcile.mutate()}>
              {reconcile.isPending ? "Сверяю…" : "Запустить сверку Redis ↔ PG"}
            </button>
          </div>
          {checkInv.data && (
            <div className={`alert ${checkInv.data.ok ? "" : "alert--danger"}`}>
              <strong>{checkInv.data.ok ? "✅ Все инварианты соблюдены" : "⚠ Нарушения инвариантов:"}</strong>
              {checkInv.data.violations.map((v) => (
                <div key={v} className="mono">
                  • {v}
                </div>
              ))}
            </div>
          )}
          {reconcile.data && (
            <div className="muted mono">
              Исправлено: {reconcile.data.fixes}
              {reconcile.data.details.length > 0 ? ` — ${reconcile.data.details.join("; ")}` : ""}
            </div>
          )}
        </div>
      </div>

      {cfg && chaos && (
        <div className="grid">
          <div className="card list">
            <div className="card__head">Стратегия и параметры</div>
            <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "flex-start" }}>
              <button
                type="button"
                className={`btn ${cfg.strategy === "sequential" ? "btn--accent" : ""}`}
                onClick={() => updateConfig.mutate({ strategy: "sequential" })}
              >
                Последовательная (v1)
              </button>
              <button
                type="button"
                className={`btn ${cfg.strategy === "broadcast" ? "btn--accent" : ""}`}
                onClick={() => updateConfig.mutate({ strategy: "broadcast" })}
              >
                Широковещательная (тест гонок)
              </button>
              <button
                type="button"
                className={`btn ${cfg.strategy === "batch" ? "btn--accent" : ""}`}
                onClick={() => updateConfig.mutate({ strategy: "batch" })}
              >
                Батч (Венгерский v2)
              </button>
              <button type="button" className="btn" disabled={runBatch.isPending} onClick={() => runBatch.mutate()}>
                {runBatch.isPending ? "Решаю батч…" : "Запустить батч сейчас"}
              </button>
            </div>
            <div className="muted mono">
              TTL оффера: {cfg.offerTtlS} с · кольца: [{cfg.radiiM.join(", ")}] м · idleBonusWeight:{" "}
              {cfg.idleBonusWeight}
            </div>
          </div>

          <div className="card list">
            <div className="card__head">Панель хаоса (Фаза 8)</div>
            <div className="list" style={{ gap: 6 }}>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  type="checkbox"
                  checked={chaos.failRedisAfterAccept}
                  onChange={(e) => updateChaos.mutate({ failRedisAfterAccept: e.target.checked })}
                />
                failRedisAfterAccept (оставить offered в Redis после accept → починит сверщик)
              </label>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  type="checkbox"
                  checked={chaos.skipOfferTimeoutJob}
                  onChange={(e) => updateChaos.mutate({ skipOfferTimeoutJob: e.target.checked })}
                />
                skipOfferTimeoutJob (сиротский оффер без таймаута BullMQ)
              </label>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  type="checkbox"
                  checked={chaos.dropOfferEvents}
                  onChange={(e) => updateChaos.mutate({ dropOfferEvents: e.target.checked })}
                />
                dropOfferEvents (потеря WS offer.created → водитель подхватит по GET /current)
              </label>
            </div>
          </div>
        </div>
      )}

      <div className="card list">
        <div className="card__head">Последние батчи диспетчеризации (Фаза 12)</div>
        {batches.data && batches.data.batches.length > 0 ? (
          <div style={{ overflowX: "auto" }}>
            <table className="table mono" style={{ width: "100%", fontSize: 12 }}>
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Солвер</th>
                  <th>Заказы</th>
                  <th>Водители</th>
                  <th>Назначено</th>
                  <th>Hungarian (с)</th>
                  <th>Greedy (с)</th>
                  <th>Δ выигрыш</th>
                  <th>Время (мс)</th>
                </tr>
              </thead>
              <tbody>
                {batches.data.batches.map((b) => {
                  const gain =
                    b.totalCostS !== null && b.greedyCostS !== null ? Math.round(b.greedyCostS - b.totalCostS) : null;
                  return (
                    <tr key={b.id}>
                      <td>{new Date(b.startedAt).toLocaleTimeString()}</td>
                      <td>{b.solver}</td>
                      <td>{b.ordersCount}</td>
                      <td>{b.driversCount}</td>
                      <td>{b.matchedCount}</td>
                      <td>{b.totalCostS !== null ? Math.round(b.totalCostS) : "—"}</td>
                      <td>{b.greedyCostS !== null ? Math.round(b.greedyCostS) : "—"}</td>
                      <td>{gain !== null ? (gain > 0 ? `-${gain} с` : `${gain} с`) : "—"}</td>
                      <td>{b.solverMs}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="muted">
            Батчи ещё не запускались. Включите стратегию «Батч» или нажмите «Запустить батч сейчас».
          </div>
        )}
      </div>

      <div className="card list">
        <div className="card__head">Инспектор сессии диспетчеризации</div>
        <div className="row" style={{ gap: 8 }}>
          <input
            className="input mono"
            placeholder="UUID заказа (orderId)"
            value={orderIdInput}
            onChange={(e) => setOrderIdInput(e.target.value)}
          />
          <button type="button" className="btn btn--accent" onClick={() => setInspectId(orderIdInput.trim() || null)}>
            Открыть
          </button>
        </div>
        {session.data && (
          <div className="list" style={{ gap: 8 }}>
            <div className="muted mono">
              status={session.data.session.status} · round={session.data.session.round} · radius=
              {session.data.session.radiusM}м · fence={session.data.session.fence} · strategy=
              {session.data.session.strategy}
            </div>
            <pre className="json-pre mono">{JSON.stringify(session.data, null, 2)}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
