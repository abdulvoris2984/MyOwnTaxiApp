import { parsePhoneNumberFromString } from "libphonenumber-js";

/** Регион по умолчанию для номеров без «+»: проект работает в Ташкенте (ADR 0008, 0019). */
const DEFAULT_REGION = "UZ";

/**
 * Нормализация телефона в E.164 (+998901234567).
 * «90 123 45 67», «+998 (90) 123-45-67», «998901234567» → один и тот же номер.
 * Невалидный (не тот формат, мало цифр, несуществующий код оператора) → null.
 */
export function normalizePhone(input: string): string | null {
  const cleaned = input.trim();
  if (cleaned.length === 0 || cleaned.length > 32) return null;
  // «998901234567» без плюса libphonenumber воспринял бы как местный номер — подставим плюс сами
  const digitsOnly = cleaned.replace(/[^\d]/g, "");
  const candidate =
    !cleaned.startsWith("+") && digitsOnly.startsWith("998") && digitsOnly.length === 12 ? `+${digitsOnly}` : cleaned;
  const parsed = parsePhoneNumberFromString(candidate, DEFAULT_REGION);
  if (!parsed?.isValid()) return null;
  return parsed.format("E.164");
}

/**
 * Маска для UI и логов: видны код страны и последние 4 цифры.
 * +998901234567 → «+998 ** ***-45-67»; другие страны → «+7 *** ***-45-67».
 */
export function maskPhone(e164: string | null | undefined): string | null {
  if (!e164) return null;
  const parsed = parsePhoneNumberFromString(e164);
  const last4 = e164.slice(-4);
  const tail = `${last4.slice(0, 2)}-${last4.slice(2)}`;
  if (!parsed) return `*** ***-${tail}`;
  const code = parsed.countryCallingCode;
  const national = parsed.nationalNumber;
  // Звёздочки по длине «середины» номера: у Узбекистана 9 цифр → «** ***», у России 10 → «*** ***»
  const hidden = Math.max(0, national.length - 4);
  const stars = hidden >= 5 ? `${"*".repeat(hidden - 3)} ***` : "*".repeat(hidden);
  return `+${code} ${stars}-${tail}`;
}
