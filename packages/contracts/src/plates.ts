/**
 * Госномера Узбекистана (ADR 0024). Частный автомобиль бывает в двух форматах:
 *   «01 A 123 BC» — код региона, буква, 3 цифры, 2 буквы;
 *   «01 123 ABC»  — код региона, 3 цифры, 3 буквы.
 * Буквы — латиница. Но пользователь с русской раскладкой наберёт «01 А 123 ВС» кириллицей,
 * и это ТОТ ЖЕ номер: кириллические двойники латинских букв переводим в латиницу.
 * Функция общая для сервера (уникальность) и сайта (живой предпросмотр при вводе).
 */

/** Кириллические буквы, внешне совпадающие с латинскими (верхний регистр). */
const CYRILLIC_LOOKALIKES: Readonly<Record<string, string>> = {
  А: "A",
  В: "B",
  Е: "E",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  У: "Y",
  Х: "X",
};

/** Коды регионов: 01 — г. Ташкент, 10 — Ташкентская обл., далее области и Каракалпакстан. */
export const UZ_PLATE_REGIONS: ReadonlySet<string> = new Set([
  "01",
  "10",
  "20",
  "25",
  "30",
  "40",
  "50",
  "60",
  "70",
  "75",
  "80",
  "85",
  "90",
  "95",
]);

const FORMAT_LETTER_FIRST = /^(\d{2})([A-Z])(\d{3})([A-Z]{2})$/;
const FORMAT_DIGITS_FIRST = /^(\d{2})(\d{3})([A-Z]{3})$/;

export type NormalizedPlate = {
  /** Для уникальности и поиска: «01A123BC» */
  normalized: string;
  /** Для показа: «01 A 123 BC» */
  display: string;
};

/** Привести ввод к каноническому виду без проверки формата (для живого предпросмотра). */
export function canonicalizePlateInput(input: string): string {
  let out = "";
  for (const ch of input.toUpperCase()) {
    if (ch === " " || ch === "-" || ch === " ") continue;
    out += CYRILLIC_LOOKALIKES[ch] ?? ch;
  }
  return out;
}

export function normalizeUzPlate(input: string): NormalizedPlate | null {
  const canon = canonicalizePlateInput(input);
  const a = FORMAT_LETTER_FIRST.exec(canon);
  if (a) {
    const [, region = "", l1 = "", digits = "", l2 = ""] = a;
    if (!UZ_PLATE_REGIONS.has(region)) return null;
    return { normalized: canon, display: `${region} ${l1} ${digits} ${l2}` };
  }
  const b = FORMAT_DIGITS_FIRST.exec(canon);
  if (b) {
    const [, region = "", digits = "", letters = ""] = b;
    if (!UZ_PLATE_REGIONS.has(region)) return null;
    return { normalized: canon, display: `${region} ${digits} ${letters}` };
  }
  return null;
}
