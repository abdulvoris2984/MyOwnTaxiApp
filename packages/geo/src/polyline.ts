import type { GeoPoint } from "./distance";

/**
 * Алгоритм Google Encoded Polyline (с настраиваемой точностью: по проекту везде precision = 6, т.е. polyline6).
 *
 * Как работает сжатие одного числа:
 *   1) координата умножается на 10^precision и округляется до целого;
 *   2) берётся разность с предыдущей точкой (дельта — у соседних вершин дороги она крошечная);
 *   3) zigzag-кодирование переносит знак в младший бит: x < 0 ? ~(x << 1) : (x << 1);
 *   4) число режется на 5-битные куски от младших к старшим; у всех кусков кроме последнего ставится бит 0x20;
 *   5) к каждому куску прибавляется 63 → печатный ASCII-символ.
 *
 * ВНИМАНИЕ (ADR 0003): внутри строки полилинии порядок ВСЕГДА (lat, lon), а в GeoJSON — [lon, lat]!
 */

function encodeSignedDelta(delta: number): string {
  // Для precision=6 максимальная разность 360 * 10^6 = 3.6e8; после << 1 это 7.2e8 < 2^31 - 1 (влезает в int32)
  let v = delta < 0 ? ~(delta << 1) : delta << 1;
  let out = "";
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>>= 5;
  }
  out += String.fromCharCode(v + 63);
  return out;
}

export function encodePolyline(points: readonly GeoPoint[], precision = 6): string {
  const factor = 10 ** precision;
  let prevLat = 0;
  let prevLon = 0;
  let result = "";

  for (const pt of points) {
    const lat = Math.round(pt.lat * factor);
    const lon = Math.round(pt.lon * factor);
    result += encodeSignedDelta(lat - prevLat);
    result += encodeSignedDelta(lon - prevLon);
    prevLat = lat;
    prevLon = lon;
  }
  return result;
}

export function decodePolyline(encoded: string, precision = 6): GeoPoint[] {
  if (!encoded) return [];
  const factor = 10 ** precision;
  const points: GeoPoint[] = [];
  let index = 0;
  let lat = 0;
  let lon = 0;

  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      if (index >= encoded.length) {
        throw new Error("Обрезанная строка полилинии (ожидалась широта)");
      }
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dLat = (result & 1) !== 0 ? ~(result >>> 1) : result >>> 1;
    lat += dLat;

    result = 0;
    shift = 0;
    do {
      if (index >= encoded.length) {
        throw new Error("Обрезанная строка полилинии (ожидалась долгота)");
      }
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dLon = (result & 1) !== 0 ? ~(result >>> 1) : result >>> 1;
    lon += dLon;

    points.push({ lat: lat / factor, lon: lon / factor });
  }

  return points;
}

/** Декодирует polyline6 сразу в массив позиций GeoJSON [lon, lat] для слоёв MapLibre. */
export function decodePolylineToGeoJson(encoded: string, precision = 6): [number, number][] {
  return decodePolyline(encoded, precision).map((p) => [p.lon, p.lat]);
}

/** Ограничивающий прямоугольник [minLon, minLat, maxLon, maxLat], округлённый до 6 знаков. */
export function computeRouteBbox(points: readonly GeoPoint[]): [number, number, number, number] | null {
  const first = points[0];
  if (!first) return null;

  let minLon = first.lon;
  let minLat = first.lat;
  let maxLon = first.lon;
  let maxLat = first.lat;

  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (!p) continue;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lat < minLat) minLat = p.lat;
    if (p.lon > maxLon) maxLon = p.lon;
    if (p.lat > maxLat) maxLat = p.lat;
  }

  const r = (v: number) => Math.round(v * 1e6) / 1e6;
  return [r(minLon), r(minLat), r(maxLon), r(maxLat)];
}
