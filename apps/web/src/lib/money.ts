/**
 * Форматирование денег и длительности ТОЛЬКО для отображения в UI (ADR 0003 / 0008).
 * Клиент никогда не считает цену — только переводит целые минорные единицы (тийины / копейки) в строку.
 */
export function formatMoneyMinor(amountMinor: number, currency = "UZS", opts: { signed?: boolean } = {}): string {
  const absMajor = Math.abs(amountMinor) / 100;
  const hasFraction = Math.abs(amountMinor) % 100 !== 0;

  const formatted = new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency,
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: hasFraction ? 2 : 0,
  }).format(absMajor);

  if (amountMinor < 0) return `−${formatted}`;
  if (opts.signed && amountMinor > 0) return `+${formatted}`;
  return formatted;
}

export function formatDurationEta(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) return `${mins} мин`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${h} ч` : `${h} ч ${rem} мин`;
}

export function formatDistanceKm(meters: number): string {
  if (meters < 1_000) return `${meters} м`;
  return `${(meters / 1_000).toFixed(1)} км`;
}
