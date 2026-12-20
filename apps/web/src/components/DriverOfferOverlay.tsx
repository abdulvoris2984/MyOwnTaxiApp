import type { DeclineReason, DriverOfferDto } from "@taxi/contracts";
import { useEffect, useState } from "react";
import { useAcceptOffer, useDeclineOffer } from "../api/dispatch";
import { formatDistanceKm, formatDurationEta, formatMoneyMinor } from "../lib/money";
import { useRealtimeStore } from "../stores/realtime";

const DECLINE_LABELS: Record<DeclineReason, string> = {
  too_far: "Далеко ехать",
  bad_area: "Неудобный район",
  busy: "Занят",
  other: "Другое",
};

function playOfferChime() {
  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1174.66, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.32);
  } catch {
    // Автозапуск звука может быть заблокирован браузером до взаимодействия
  }
}

/** Карточка входящего оффера водителя с обратным отсчётом по серверным часам. */
export function DriverOfferOverlay({ offer }: { offer: DriverOfferDto }) {
  const accept = useAcceptOffer();
  const decline = useDeclineOffer();
  const clockOffsetMs = useRealtimeStore((s) => s.serverOffsetMs ?? 0);
  const [declineReason, setDeclineReason] = useState<DeclineReason>("too_far");
  const [secondsLeft, setSecondsLeft] = useState<number>(() => {
    const expiresMs = new Date(offer.expiresAt).getTime();
    return Math.max(0, Math.ceil((expiresMs - (Date.now() + clockOffsetMs)) / 1000));
  });

  useEffect(() => {
    if (offer.offerId) playOfferChime();
  }, [offer.offerId]);

  useEffect(() => {
    const expiresMs = new Date(offer.expiresAt).getTime();
    const tick = () => {
      const rem = Math.max(0, Math.ceil((expiresMs - (Date.now() + clockOffsetMs)) / 1000));
      setSecondsLeft(rem);
    };
    tick();
    const t = window.setInterval(tick, 250);
    return () => window.clearInterval(t);
  }, [offer.expiresAt, clockOffsetMs]);

  const busy = accept.isPending || decline.isPending;

  return (
    <div
      className="card list"
      style={{
        gap: 10,
        border: "2px solid var(--accent)",
        boxShadow: "0 12px 32px rgba(0,0,0,0.22)",
      }}
      role="dialog"
      aria-label="Входящий оффер заказа"
    >
      <div className="row">
        <div>
          <strong style={{ fontSize: "var(--text-lg)" }}>Новый заказ · {offer.vehicleClass}</strong>
          <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
            раунд {offer.round} · ранг #{offer.rank} · {formatMoneyMinor(offer.priceMinor, offer.currency)}
          </div>
        </div>
        <span
          className={`pill-badge mono ${secondsLeft <= 5 ? "pill-badge--danger" : "pill-badge--ok"}`}
          style={{ fontSize: "var(--text-md)" }}
        >
          {secondsLeft} с
        </span>
      </div>

      <div className="list" style={{ gap: 4, fontSize: "var(--text-sm)" }}>
        <div>
          <strong>Подача:</strong> {offer.pickup.street} ({formatDistanceKm(offer.pickup.distanceM)}, ~
          {formatDurationEta(offer.pickup.etaS)})
        </div>
        {offer.dropoffArea && (
          <div className="muted">
            <strong>Направление:</strong> {offer.dropoffArea}
          </div>
        )}
      </div>

      <div className="row" style={{ gap: 8 }}>
        <button
          type="button"
          className="btn btn--accent"
          style={{ flex: 2 }}
          disabled={busy || secondsLeft === 0}
          onClick={() => accept.mutate(offer.offerId)}
        >
          {accept.isPending ? "Принимаем…" : `Принять (${secondsLeft} с)`}
        </button>
        <select
          className="input"
          style={{ flex: 1 }}
          value={declineReason}
          onChange={(e) => setDeclineReason(e.target.value as DeclineReason)}
          aria-label="Причина отказа"
        >
          {(Object.keys(DECLINE_LABELS) as DeclineReason[]).map((r) => (
            <option key={r} value={r}>
              {DECLINE_LABELS[r]}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => decline.mutate({ offerId: offer.offerId, reason: declineReason })}
        >
          {decline.isPending ? "…" : "Отклонить"}
        </button>
      </div>
    </div>
  );
}
