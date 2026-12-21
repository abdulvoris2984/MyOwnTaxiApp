import { useState } from "react";
import {
  useSurgeConfig,
  useSurgeConversion,
  useSurgeEmergency,
  useSurgeHeatmap,
  useSurgeOverride,
  useSurgeTick,
} from "../../api/surge";

export function DevSurgeTab() {
  const heatmap = useSurgeHeatmap("tas", true);
  const config = useSurgeConfig("tas", true);
  const conversion = useSurgeConversion(true);
  const emergency = useSurgeEmergency();
  const tick = useSurgeTick();
  const override = useSurgeOverride();

  const [cellInput, setCellInput] = useState("882a100d2dfffff");
  const [multInput, setMultInput] = useState(1.8);

  const cfg = config.data;
  const hm = heatmap.data;

  return (
    <div className="list" style={{ marginTop: "var(--space-3)" }}>
      <div className="grid">
        <div className="card list">
          <div className="card__head">Управление Surge (Ташкент · tas)</div>
          {cfg ? (
            <>
              <div className="muted mono">
                v{cfg.version} · res=H3 r{cfg.resolution} · EWMA λ={cfg.ewmaLambda} · spatial={cfg.spatialWeight} ·
                cap=×{cfg.maxMultiplier} · confirm≥×{cfg.confirmThreshold}
              </div>
              <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "flex-start" }}>
                <button
                  type="button"
                  className="btn btn--accent"
                  disabled={tick.isPending}
                  onClick={() => tick.mutate("tas")}
                >
                  {tick.isPending ? "Считаю…" : "Выполнить шаг Surge сейчас"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={emergency.isPending}
                  onClick={() =>
                    emergency.mutate({
                      area: "tas",
                      enabled: !cfg.emergency,
                      reason: cfg.emergency ? "manual_off" : "manual_emergency",
                    })
                  }
                >
                  {cfg.emergency ? "Выключить аварийный режим" : "🚨 Аварийный режим (×1.0 везде)"}
                </button>
              </div>
            </>
          ) : (
            <div className="muted">Загружаю конфиг surge… (нужна роль admin)</div>
          )}
        </div>

        <div className="card list">
          <div className="card__head">Ручной Override ячейки H3 r8 (dev)</div>
          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
            <input
              className="input mono"
              style={{ flex: 2 }}
              value={cellInput}
              onChange={(e) => setCellInput(e.target.value)}
              placeholder="H3 r8 cell"
            />
            <input
              type="number"
              step={0.1}
              min={1}
              max={3}
              className="input mono"
              style={{ width: 90 }}
              value={multInput}
              onChange={(e) => setMultInput(Number(e.target.value))}
            />
            <button
              type="button"
              className="btn btn--accent"
              disabled={override.isPending}
              onClick={() => override.mutate({ area: "tas", cell: cellInput.trim(), multiplier: multInput, ttlS: 300 })}
            >
              Задать
            </button>
          </div>
          {hm && (
            <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
              Активных ячеек на карте: {hm.cells.length} · v{hm.version} {hm.emergency ? "· EMERGENCY" : ""}
            </div>
          )}
        </div>
      </div>

      {conversion.data && (
        <div className="card list">
          <div className="card__head">Конверсия quotes → orders по корзинам Surge (width_bucket)</div>
          <div className="list" style={{ gap: 4 }}>
            {conversion.data.buckets.length === 0 ? (
              <div className="muted">Нет данных за последние 24 часа</div>
            ) : (
              conversion.data.buckets.map((b) => (
                <div key={b.bucket} className="inspector-item">
                  <strong className="mono">{b.bucket}</strong>
                  <span className="muted mono">
                    quotes: {b.quotesCount} · orders: {b.ordersCount} · CR:{" "}
                    <strong>{Math.round(b.conversionRate * 100)}%</strong>
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
