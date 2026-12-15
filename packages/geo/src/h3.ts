import { cellToLatLng, latLngToCell } from "h3-js";
import type { GeoPoint } from "./distance";

/**
 * Разрешение H3 для квантования точки смещения (location bias) в автодополнении:
 * r7 ≈ 5,16 км², длина ребра ≈ 1,41 км — пользователи одного района делят общий кэш подсказок.
 */
export const H3_AUTOCOMPLETE_BIAS_RES = 7;

/**
 * Разрешение H3 для кэша обратного геокодинга под пином:
 * r12 ≈ 307 м², длина ребра ≈ 10,9 м — мелкие сдвиги пина у одного подъезда попадают в кэш.
 */
export const H3_REVERSE_PIN_RES = 12;

/**
 * ВНИМАНИЕ (ADR 0003): h3-js принимает (lat, lng) — в обратном порядке относительно GeoJSON [lon, lat]!
 * Эта обёртка принимает наш стандартный объект { lat, lon }, чтобы порядок нигде не перепутали.
 */
export function pointToH3Cell(point: GeoPoint, resolution: number): string {
  return latLngToCell(point.lat, point.lon, resolution);
}

export function h3CellCenter(cell: string): GeoPoint {
  const [lat, lon] = cellToLatLng(cell);
  return { lat, lon };
}
