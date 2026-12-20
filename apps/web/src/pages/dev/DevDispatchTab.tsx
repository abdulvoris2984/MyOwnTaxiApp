import { useState } from "react";
import {
  useDevDispatchConfig,
  useDevInvariants,
  useDispatchMetrics,
  useDispatchSessionInspect,
  useForceReconcile,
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
