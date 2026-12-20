import { useState } from "react";
import { useCreateTip, useOrderFare, useOrderReceipt, useSubmitRating } from "../api/payments";
import { formatMoneyMinor } from "../lib/money";

const RATING_TAGS = ["Чистый салон", "Вежливый водитель", "Аккуратная езда", "Быстрая подача"];
const TIP_PRESETS_MINOR = [500_000, 1_000_000, 1_500_000]; // 5 000 / 10 000 / 15 000 сум

/** Экран итога завершённой поездки: финальная цена, чек, чаевые и оценка 1–5★. */
export function TripSummaryReceiptCard({ orderId, currency }: { orderId: string; currency: string }) {
  const fare = useOrderFare(orderId, true);
  const receipt = useOrderReceipt(orderId, true);
  const tip = useCreateTip(orderId);
  const rating = useSubmitRating(orderId);

  const [stars, setStars] = useState(5);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [rated, setRated] = useState(false);
  const [tipped, setTipped] = useState(false);

  function toggleTag(tag: string) {
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]));
  }

  return (
    <div className="card list" style={{ gap: 10 }}>
      <div className="row">
        <strong>Итог поездки и чек</strong>
        {receipt.data && <span className="pill-badge mono">№ {receipt.data.number}</span>}
      </div>

      {fare.data && (
        <div className="list" style={{ gap: 4 }}>
          {fare.data.lines.map((l) => (
            <div key={`${l.code}-${l.label}`} className="row" style={{ fontSize: "var(--text-xs)" }}>
              <span className="muted">{l.label}</span>
              <span className="mono">{formatMoneyMinor(l.amountMinor, fare.data.currency)}</span>
            </div>
          ))}
          <div className="row" style={{ borderTop: "1px solid var(--border)", paddingTop: 4 }}>
            <strong>Итого</strong>
            <strong className="mono">{formatMoneyMinor(fare.data.finalMinor, fare.data.currency)}</strong>
          </div>
        </div>
      )}

      {!tipped ? (
        <div className="list" style={{ gap: 4 }}>
          <span className="muted" style={{ fontSize: "var(--text-xs)" }}>
            Чаевые водителю (100% на баланс):
          </span>
          <div className="row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-start" }}>
            {TIP_PRESETS_MINOR.map((amt) => (
              <button
                key={amt}
                type="button"
                className="btn"
                disabled={tip.isPending}
                onClick={() =>
                  tip.mutate(
                    { amountMinor: amt, idempotencyKey: `tip-${orderId}-${amt}` },
                    { onSuccess: () => setTipped(true) },
                  )
                }
              >
                +{formatMoneyMinor(amt, currency)}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
          ✅ Чаевые отправлены водителю
        </div>
      )}

      {!rated ? (
        <div className="list" style={{ gap: 6 }}>
          <div className="row" style={{ gap: 4, justifyContent: "flex-start" }}>
            {[1, 2, 3, 4, 5].map((n) => (
              <button
                key={n}
                type="button"
                className={`btn ${stars >= n ? "btn--accent" : ""}`}
                onClick={() => setStars(n)}
                aria-label={`Поставить ${n} звёзд`}
              >
                ★
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {RATING_TAGS.map((tag) => (
              <button
                key={tag}
                type="button"
                className={`btn ${selectedTags.includes(tag) ? "btn--accent" : ""}`}
                style={{ fontSize: "var(--text-xs)", padding: "2px 8px" }}
                onClick={() => toggleTag(tag)}
              >
                {tag}
              </button>
            ))}
          </div>
          <input
            className="input"
            placeholder="Комментарий к поездке (необязательно)"
            maxLength={500}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
          <button
            type="button"
            className="btn btn--accent"
            disabled={rating.isPending}
            onClick={() => rating.mutate({ stars, tags: selectedTags, comment }, { onSuccess: () => setRated(true) })}
          >
            {rating.isPending ? "Сохраняем…" : `Отправить оценку (${stars}★)`}
          </button>
        </div>
      ) : (
        <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
          ✅ Оценка ({stars}★) учтена в рейтинге водителя
        </div>
      )}
    </div>
  );
}
