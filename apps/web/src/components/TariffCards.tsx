import type { CreateQuotesResponse, QuoteOption } from "@taxi/contracts";
import { useEffect, useRef, useState } from "react";
import { formatDistanceKm, formatDurationEta, formatMoneyMinor } from "../lib/money";
import { useToasts } from "../stores/toasts";
import { useTripDraftStore } from "../stores/trip-draft";
import { FareBreakdownModal } from "./FareBreakdownModal";

const CLASS_ICONS: Record<string, string> = {
  econom: "🚕",
  comfort: "🚗",
  business: "🚘",
  xl: "🚐",
};

/**
 * Горизонтальные карточки тарифов («Эконом / Комфорт / Бизнес / Минивэн XL»):
 * - автообновляют quote за ~30 с до истечения expiresAt и подсвечивают плашку «Цена обновлена»;
 * - кнопка «Заказать» передаёт ТОЛЬКО quoteId (клиент никогда не присылает свою цену).
 */
export function TariffCards({
  quotes,
  isFetching,
  onRequestRefresh,
  onOrder,
  orderPending = false,
}: {
  quotes: CreateQuotesResponse;
  isFetching: boolean;
  onRequestRefresh: () => void;
  onOrder?: (option: QuoteOption) => void;
  orderPending?: boolean;
}) {
  const selectedClass = useTripDraftStore((s) => s.selectedClass);
  const setSelectedClass = useTripDraftStore((s) => s.setSelectedClass);
  const setSelectedRouteId = useTripDraftStore((s) => s.setSelectedRouteId);
  const pushToast = useToasts((s) => s.push);

  const [detailsOption, setDetailsOption] = useState<QuoteOption | null>(null);
  const [confirmingSurge, setConfirmingSurge] = useState(false);
  const [priceRefreshedBanner, setPriceRefreshedBanner] = useState(false);
  const prevGroupIdRef = useRef<string>(quotes.quoteGroupId);
  const hadAutoRefreshRef = useRef(false);

  // Автообновление котировки за 30 секунд до истечения 5-минутного TTL
  useEffect(() => {
    const expiresMs = new Date(quotes.expiresAt).getTime();
    const refreshInMs = Math.max(2_000, expiresMs - Date.now() - 30_000);
    const timer = window.setTimeout(() => {
      hadAutoRefreshRef.current = true;
      onRequestRefresh();
    }, refreshInMs);
    return () => window.clearTimeout(timer);
  }, [quotes.expiresAt, onRequestRefresh]);

  useEffect(() => {
    if (prevGroupIdRef.current !== quotes.quoteGroupId) {
      prevGroupIdRef.current = quotes.quoteGroupId;
      if (hadAutoRefreshRef.current) {
        hadAutoRefreshRef.current = false;
        setPriceRefreshedBanner(true);
        const t = window.setTimeout(() => setPriceRefreshedBanner(false), 5_000);
        return () => window.clearTimeout(t);
      }
    }
  }, [quotes.quoteGroupId]);

  const activeOption = quotes.options.find((o) => o.vehicleClass === selectedClass) ?? quotes.options[0];

  function handleOrderClick() {
    if (!activeOption?.orderable) return;
    if (activeOption.surge?.requiresConfirmation && !confirmingSurge) {
      setConfirmingSurge(true);
      return;
    }
    setConfirmingSurge(false);
    if (onOrder) {
      onOrder(activeOption);
      return;
    }
    pushToast({
      kind: "info",
      title: `Готов запрос заказа по quoteId`,
      detail: `Тариф «${activeOption.title}» · quoteId=${activeOption.quoteId.slice(0, 13)}…`,
    });
  }

  return (
    <div className="list" style={{ gap: 8 }}>
      {/* Переключатель альтернатив маршрута (дублирует клик по серым линиям на карте) */}
      {quotes.route.alternatives.length > 1 && (
        <div className="alt-pills" role="tablist" aria-label="Варианты маршрута">
          {quotes.route.alternatives.map((alt, idx) => {
            const active = alt.id === quotes.route.selectedRouteId;
            return (
              <button
                key={alt.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`alt-pill ${active ? "alt-pill--active" : ""}`}
                onClick={() => setSelectedRouteId(alt.id)}
              >
                <strong>Маршрут {idx + 1}</strong> · {formatDurationEta(alt.etaS)} · {formatDistanceKm(alt.distanceM)}
              </button>
            );
          })}
        </div>
      )}

      <div className="row" style={{ flexWrap: "wrap" }}>
        <span className="muted">
          В пути <strong>~{formatDurationEta(quotes.route.etaS)}</strong> · {formatDistanceKm(quotes.route.distanceM)}
          {quotes.route.etaLabel ? ` · ${quotes.route.etaLabel} (×${quotes.route.etaFactor})` : ""}
        </span>
        {priceRefreshedBanner && <span className="pill-badge pill-badge--ok">Цена обновлена</span>}
        {isFetching && <span className="muted">пересчёт…</span>}
      </div>

      {quotes.route.warnings.map((w) => (
        <div key={w} className="alert alert--warn" style={{ fontSize: "var(--text-xs)" }}>
          {w}
        </div>
      ))}

      {/* Горизонтальная лента карточек тарифов */}
      <section className="tariff-strip" aria-label="Выбор класса автомобиля">
        {quotes.options.map((opt) => {
          const selected = opt.vehicleClass === activeOption?.vehicleClass;
          return (
            <div key={opt.quoteId} className={`tariff-card ${selected ? "tariff-card--selected" : ""}`}>
              <button
                type="button"
                aria-pressed={selected}
                className="tariff-card__select"
                onClick={() => setSelectedClass(opt.vehicleClass)}
              >
                <div className="tariff-card__top">
                  <span className="tariff-card__icon" aria-hidden>
                    {CLASS_ICONS[opt.vehicleClass] ?? "🚕"}
                  </span>
                  <span className="muted" style={{ fontSize: 11 }}>
                    {opt.seats} мест
                  </span>
                </div>
                <div className="tariff-card__title">{opt.title}</div>
                {opt.etaToPickupS != null && (
                  <div className="muted" style={{ fontSize: 11 }}>
                    подача ~{Math.max(1, Math.round(opt.etaToPickupS / 60))} мин
                  </div>
                )}
                <div className="tariff-card__price mono">
                  {opt.approximate ? "≈ " : ""}
                  {formatMoneyMinor(opt.priceMinor, opt.currency)}
                </div>
                {opt.surge && opt.surge.multiplier > 1.0 && (
                  <div style={{ display: "flex", gap: 4, alignItems: "center", justifyContent: "center" }}>
                    <span className="pill-badge pill-badge--danger mono">⚡ ×{opt.surge.multiplier.toFixed(1)}</span>
                    <span className="muted mono" style={{ fontSize: 10, textDecoration: "line-through" }}>
                      {formatMoneyMinor(opt.surge.basePriceMinor, opt.currency)}
                    </span>
                  </div>
                )}
                {opt.approximate && <span className="pill-badge">примерно</span>}
              </button>
              <button
                type="button"
                className="tariff-card__info"
                onClick={() => setDetailsOption(opt)}
                aria-label={`Детализация цены тарифа ${opt.title}`}
              >
                Детали цены
              </button>
            </div>
          );
        })}
      </section>

      {confirmingSurge && activeOption?.surge && (
        <div className="card list" style={{ gap: 6, border: "2px solid var(--accent)" }}>
          <strong>Повышенный спрос ×{activeOption.surge.multiplier.toFixed(1)}</strong>
          <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
            {activeOption.surge.explanation}. Цена{" "}
            <strong>{formatMoneyMinor(activeOption.priceMinor, activeOption.currency)}</strong> вместо обычной{" "}
            {formatMoneyMinor(activeOption.surge.basePriceMinor, activeOption.currency)}.
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn btn--accent" style={{ flex: 1 }} onClick={handleOrderClick}>
              Подтвердить и заказать
            </button>
            <button type="button" className="btn" onClick={() => setConfirmingSurge(false)}>
              Отмена
            </button>
          </div>
        </div>
      )}

      {activeOption && (
        <button
          type="button"
          className="btn btn--accent order-cta"
          disabled={!activeOption.orderable || orderPending}
          onClick={handleOrderClick}
        >
          {orderPending
            ? "Создаём заказ…"
            : activeOption.orderable
              ? `Заказать «${activeOption.title}» · ${formatMoneyMinor(activeOption.priceMinor, activeOption.currency)}`
              : "Заказ недоступен — цена приблизительная (OSRM не отвечает)"}
        </button>
      )}

      {detailsOption && (
        <FareBreakdownModal
          option={detailsOption}
          distanceM={quotes.route.distanceM}
          etaS={quotes.route.etaS}
          etaFactor={quotes.route.etaFactor}
          etaLabel={quotes.route.etaLabel}
          expiresAt={quotes.expiresAt}
          onClose={() => setDetailsOption(null)}
        />
      )}
    </div>
  );
}
