/**
 * Пирамида тайлов Web Mercator (EPSG:3857), схема XYZ: x — слева направо, y — СВЕРХУ вниз.
 * На зуме z мир — сетка 2^z × 2^z тайлов.
 */

/** Предел широты Web Mercator: при ±85.0511° мир становится квадратом. */
export const MAX_MERCATOR_LAT = 85.0511287798066;

/** Длина экватора, м (WGS 84) — для перевода «пиксели ↔ метры». */
export const EARTH_CIRCUMFERENCE_M = 40_075_016.686;

export type Tile = { z: number; x: number; y: number };

const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/**
 * Координата → номер тайла.
 *   x = floor((lon + 180) / 360 · 2^z)
 *   y = floor((1 − asinh(tan φ) / π) / 2 · 2^z),  φ — широта в радианах
 */
export function lonLatToTile(lon: number, lat: number, z: number): Tile {
  const n = 2 ** z;
  const phi = toRad(clamp(lat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT));
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.asinh(Math.tan(phi)) / Math.PI) / 2) * n);
  // lon = 180 и lat = −85.05 дали бы номер n — это уже «за краем» мира
  return { z, x: clamp(x, 0, n - 1), y: clamp(y, 0, n - 1) };
}

/**
 * Номер тайла → координата его северо-западного (левого верхнего) угла.
 *   lon = x / 2^z · 360 − 180
 *   lat = atan(sinh(π · (1 − 2y / 2^z)))
 */
export function tileToLonLat(x: number, y: number, z: number): { lon: number; lat: number } {
  const n = 2 ** z;
  return {
    lon: (x / n) * 360 - 180,
    lat: toDeg(Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)))),
  };
}

/** Границы тайла: [запад, юг, восток, север] в градусах. */
export function tileBounds(tile: Tile): [number, number, number, number] {
  const nw = tileToLonLat(tile.x, tile.y, tile.z);
  const se = tileToLonLat(tile.x + 1, tile.y + 1, tile.z);
  return [nw.lon, se.lat, se.lon, nw.lat];
}

/**
 * Сколько метров на местности в одном пикселе экрана.
 * В MapLibre «зум» определён через тайл 512 px (на зуме 0 мир шириной 512 px),
 * у классических растровых карт — через 256 px. Поэтому параметр tileSize.
 */
export function metersPerPixel(lat: number, zoom: number, tileSize = 512): number {
  return (EARTH_CIRCUMFERENCE_M * Math.cos(toRad(lat))) / (tileSize * 2 ** zoom);
}
