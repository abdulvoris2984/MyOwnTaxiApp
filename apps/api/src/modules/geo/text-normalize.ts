import type { HighlightRange } from "@taxi/contracts";

const MAX_QUERY_CODEPOINTS = 200;

/** Варианты апострофа в узбекской латинице (oʻ, gʻ, ko'chasi, ko‘chasi) → единый ASCII ' */
const APOSTROPHE_VARIANTS_RE = /[\u02BB\u02BC\u2018\u2019\u201B\u0060\u00B4]/g;

/**
 * Раскрытие типовых адресных сокращений (русских и узбекских) для канонического ключа кэша.
 * Важно: применяем только на границах слов (не трогаем «улыбка», «домбра», «проспективный»).
 */
const ABBREVIATIONS: readonly [RegExp, string][] = [
  // Компактные номера корпусов и строений, слитые с номером дома: «7с1» → «7 строение 1», «15к2» → «15 корпус 2»
  [/(^|[\s,])(\d+[а-яa-z]?)с(\d+)\b/gu, "$1$2 строение $3"],
  [/(^|[\s,])(\d+[а-яa-z]?)к(\d+)\b/gu, "$1$2 корпус $3"],

  // Узбекские сокращения улиц и массивов
  [/(^|[\s,.-])shoh\s+k(?:\.|(?=\s|$|,))/gu, "$1shoh ko'chasi"],
  [/(^|[\s,.-])k-si(?=\s|$|,|\.)/gu, "$1ko'chasi"],
  [/(^|[\s,.-])m-v(?:\.|(?=\s|$|,))/gu, "$1massiv"],

  // Русские типы улиц и районов
  [/(^|[\s,])ул(?:\.|(?=\s|$|,))/gu, "$1улица"],
  [/(^|[\s,])(?:пр-кт|пр-т|просп\.|пр\.)(?=\s|$|,)/gu, "$1проспект"],
  [/(^|[\s,])(?:пр-кт|пр-т)(?=\s|$|,)/gu, "$1проспект"],
  [/(^|[\s,])пер(?:\.|(?=\s|$|,))/gu, "$1переулок"],
  [/(^|[\s,])(?:б-р|бул\.)(?=\s|$|,)/gu, "$1бульвар"],
  [/(^|[\s,])б-р(?=\s|$|,)/gu, "$1бульвар"],
  [/(^|[\s,])пл(?:\.|(?=\s|$|,))/gu, "$1площадь"],
  [/(^|[\s,])ш\.(?=\s|$|,)/gu, "$1шоссе"],
  [/(^|[\s,])наб(?:\.|(?=\s|$|,))/gu, "$1набережная"],
  [/(^|[\s,])туп(?:\.|(?=\s|$|,))/gu, "$1тупик"],
  [/(^|[\s,])(?:мкр\.|мкр|м-н)(?=\s|$|,)/gu, "$1микрорайон"],
  [/(^|[\s,])кв-л(?=\s|$|,)/gu, "$1квартал"],

  // Строение и корпус («д. 7 стр. 1», «корп. 2», «к. 3»)
  [/(^|[\s,])стр(?:\.|(?=\s+\d))/gu, "$1строение"],
  [/(^|[\s,])(?:корп\.|корп|к\.)(?=\s*\d)/gu, "$1корпус "],
  [/(^|[\s,])к(?=\s+\d)/gu, "$1корпус"],

  // «д. 15» / «дом 15» → «15» (в «Детский дом» без цифры после «дом» слово сохраняется!)
  [/(^|[\s,])(?:д\.|дом)(?=\s*\d)/gu, "$1 "],
  [/(^|[\s,])д(?=\s+\d)/gu, "$1"],
];

/**
 * Нормализация поискового запроса для ключа кэша и сравнения строк:
 *   1) обрезка по кодовым точкам Unicode (не режет суррогатные пары эмодзи пополам);
 *   2) NFKC → единый апостроф → нижний регистр (ru) → ё → е;
 *   3) раскрытие сокращений («ул.», «пр-т», «д. 7 стр. 1», «7к2», «k-si»);
 *   4) удаление шумовой пунктуации с сохранением `/` (дроби домов «7/2»), `-` и `'` внутри слов.
 */
export function normalizeSearchQuery(raw: string): string {
  const truncated = Array.from(raw.trim()).slice(0, MAX_QUERY_CODEPOINTS).join("");
  if (!truncated) return "";

  let s = truncated.normalize("NFKC").replace(APOSTROPHE_VARIANTS_RE, "'").toLocaleLowerCase("ru").replaceAll("ё", "е");

  for (const [pattern, replacement] of ABBREVIATIONS) {
    s = s.replace(pattern, replacement);
  }

  // Оставляем буквы любого алфавита, цифры, пробелы, `/`, `-` и апостроф `'` внутри слов
  s = s.replace(/[^\p{L}\p{N}\s/'-]/gu, " ");
  // Одиночные дефисы/слэши/апострофы по краям слов убираем, а внутри («7/2», «янги-сергели», «ko'chasi») — оставляем
  s = s.replace(/(^|\s)[/'-]+|[/']+($|\s)|-+($|\s)/gu, " ");
  return s.replace(/\s+/g, " ").trim();
}

function foldForMatch(s: string): string {
  return s.replace(APOSTROPHE_VARIANTS_RE, "'").toLocaleLowerCase("ru").replaceAll("ё", "е");
}

/**
 * Вычисляет непересекающиеся диапазоны [start, end) подсветки токенов запроса в заголовке места.
 * Возвращает только индексы символов — фронтенд режет строку на текстовые узлы без innerHTML (защита от XSS).
 */
export function computeHighlightRanges(title: string, rawQuery: string): HighlightRange[] {
  if (!title || !rawQuery) return [];

  const foldedTitle = foldForMatch(title);
  // foldForMatch меняет символы 1-к-1 (ё→е, апострофы→'), защищаемся на случай нестандартной длины
  if (foldedTitle.length !== title.length) return [];

  const tokens = Array.from(
    new Set(
      foldForMatch(rawQuery.normalize("NFKC"))
        .split(/[^\p{L}\p{N}'/-]+/u)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 || /^\d+$/.test(t)),
    ),
  );
  if (tokens.length === 0) return [];

  const rawRanges: HighlightRange[] = [];
  for (const token of tokens) {
    let from = 0;
    while (from < foldedTitle.length) {
      const idx = foldedTitle.indexOf(token, from);
      if (idx === -1) break;
      rawRanges.push([idx, idx + token.length]);
      from = idx + token.length;
    }
  }

  if (rawRanges.length === 0) return [];
  rawRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged: HighlightRange[] = [];
  for (const [start, end] of rawRanges) {
    const last = merged[merged.length - 1];
    if (!last || start > last[1]) {
      merged.push([start, end]);
    } else if (end > last[1]) {
      last[1] = end;
    }
  }
  return merged;
}
