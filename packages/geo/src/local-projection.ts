import type { GeoPoint } from "./distance";

const EARTH_RADIUS_M = 6_371_000;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export type LocalMeters = { x: number; y: number };

/**
 * Локальная равнопромежуточная проекция (ENU — East/North в метрах) вокруг опорной точки города.
 * На масштабе города (~50×50 км) погрешность < 0,1%, зато фильтр Калмана работает в метрах, а не градусах.
 */
export function toLocalMeters(point: GeoPoint, origin: GeoPoint): LocalMeters {
  const cosLat = Math.cos(origin.lat * DEG2RAD);
  const x = EARTH_RADIUS_M * ((point.lon - origin.lon) * DEG2RAD) * cosLat;
  const y = EARTH_RADIUS_M * ((point.lat - origin.lat) * DEG2RAD);
  return { x, y };
}

export function fromLocalMeters(pos: LocalMeters, origin: GeoPoint): GeoPoint {
  const cosLat = Math.cos(origin.lat * DEG2RAD);
  const lat = origin.lat + (pos.y / EARTH_RADIUS_M) * RAD2DEG;
  const lon = origin.lon + (pos.x / (EARTH_RADIUS_M * Math.max(1e-6, cosLat))) * RAD2DEG;
  return { lat, lon };
}

/** Кратчайшая угловая разность в диапазоне [-180, 180): 350° → 10° даёт +20°, а не -340°. */
export function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
  return ((((toDeg - fromDeg) % 360) + 540) % 360) - 180;
}

/** Плавный поворот по кратчайшей дуге, t ∈ [0, 1]. */
export function lerpAngleDeg(fromDeg: number, toDeg: number, t: number): number {
  const delta = shortestAngleDeltaDeg(fromDeg, toDeg);
  return (((fromDeg + delta * t) % 360) + 360) % 360;
}

/** Точка на расстоянии distanceM по азимуту bearingDeg от старта (сферическая формула для dead reckoning). */
export function destinationPoint(origin: GeoPoint, bearingDeg: number, distanceM: number): GeoPoint {
  if (distanceM <= 0) return { ...origin };
  const angDist = distanceM / EARTH_RADIUS_M;
  const brng = bearingDeg * DEG2RAD;
  const lat1 = origin.lat * DEG2RAD;
  const lon1 = origin.lon * DEG2RAD;

  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinAng = Math.sin(angDist);
  const cosAng = Math.cos(angDist);

  const sinLat2 = sinLat1 * cosAng + cosLat1 * sinAng * Math.cos(brng);
  const lat2 = Math.asin(Math.max(-1, Math.min(1, sinLat2)));
  const lon2 = lon1 + Math.atan2(Math.sin(brng) * sinAng * cosLat1, cosAng - sinLat1 * Math.sin(lat2));

  return {
    lat: lat2 * RAD2DEG,
    lon: ((lon2 * RAD2DEG + 540) % 360) - 180,
  };
}
