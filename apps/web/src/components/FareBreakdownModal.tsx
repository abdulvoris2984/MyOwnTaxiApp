import type { QuoteOption } from "@taxi/contracts";
import { useState } from "react";
import { usePublicTariffs } from "../api/hooks";
import { formatDistanceKm, formatDurationEta, formatMoneyMinor } from "../lib/money";

/**
 * Модальное окно детализации цены (breakdown) и публичной карточки тарифов города:
 * показывает, из каких ровно слагаемых сложилась фиксированная цена quote.
 */
export function FareBreakdownModal({
  option,
  distanceM,
  etaS,
  etaFactor,
  etaLabel,
  expiresAt,
  onClose,
}: {
  option: QuoteOption;
  distanceM: number;
  etaS: number;
  etaFactor: number;
  etaLabel: string | null;
  expiresAt: string;
  onClose: () => void;
}) {
  const [showTariffCard, setShowTariffCard] = useState(false);
  const tariffs = usePublicTariffs();
  const currentTariff = tariffs.data?.items.find((t) => t.vehicleClass === option.vehicleClass);

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`Детализация тарифа ${option.title}`}>
      <div className="modal-sheet card list">
        <div className="row">
          <div>
            <h3 style={{ margin: 0 }}>
              Тариф «{option.title}» · {option.seats} мест
            </h3>
            <div className="muted">
              {formatDistanceKm(distanceM)} · ~{formatDurationEta(etaS)}
              {etaFactor !== 1 ? ` (трафик ×${etaFactor}${etaLabel ? ` — ${etaLabel}` : ""})` : ""}
            </div>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            ✕ Закрыть
          </button>
        </div>

        {option.approximate && (
          <div className="alert alert--warn">
            Роутер OSRM временно недоступен — показана приблизительная оценка по прямой × 1,35. Оформление заказа по
            этой котировке отключено.
          </div>
        )}

        <div className="breakdown-table">
          {option.breakdown.lines.map((line) => (
            <div key={`${line.code}-${line.label}`} className="breakdown-row">
              <span>{line.label}</span>
              <span className="mono" style={{ fontWeight: 600 }}>
                {formatMoneyMinor(line.amountMinor, option.currency, {
                  signed: line.code === "ROUNDING" || line.code === "ZONE_SURCHARGE" || line.code === "SUBURBAN",
                })}
              </span>
            </div>
          ))}
          <div className="breakdown-row breakdown-row--total">
            <strong>Итого</strong>
            <strong className="mono">
              {option.approximate ? "≈ " : ""}
              {formatMoneyMinor(option.breakdown.totalMinor, option.currency)}
            </strong>
          </div>
        </div>

        <div className="muted mono" style={{ fontSize: 11 }}>
          quoteId: {option.quoteId} · версия тарифа v{option.tariffVersion} · действует до{" "}
          {new Date(expiresAt).toLocaleTimeString("ru-RU")}
        </div>

        <button type="button" className="btn" onClick={() => setShowTariffCard((v) => !v)}>
          {showTariffCard ? "▲ Скрыть правила тарифа" : "▼ Показать правила тарифа города"}
        </button>

        {showTariffCard && currentTariff && (
          <div className="tariff-rules list">
            <div className="row">
              <span>Посадка</span>
              <span className="mono">{formatMoneyMinor(currentTariff.baseFareMinor, currentTariff.currency)}</span>
            </div>
            <div className="row">
              <span>За 1 км по городу</span>
              <span className="mono">{formatMoneyMinor(currentTariff.perKmMinor, currentTariff.currency)}</span>
            </div>
            <div className="row">
              <span>За 1 минуту в пути</span>
              <span className="mono">{formatMoneyMinor(currentTariff.perMinMinor, currentTariff.currency)}</span>
            </div>
            <div className="row">
              <span>Минимальная стоимость</span>
              <span className="mono">{formatMoneyMinor(currentTariff.minFareMinor, currentTariff.currency)}</span>
            </div>
            <div className="row">
              <span>Бесплатное ожидание</span>
              <span className="mono">{Math.round(currentTariff.freeWaitingS / 60)} мин</span>
            </div>
            {tariffs.data && tariffs.data.zoneSurcharges.length > 0 && (
              <div className="muted" style={{ marginTop: 4 }}>
                Зоны доплат:{" "}
                {tariffs.data.zoneSurcharges
                  .map((z) => `${z.name} (+${formatMoneyMinor(z.amountMinor, currentTariff.currency)})`)
                  .join(" · ")}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
