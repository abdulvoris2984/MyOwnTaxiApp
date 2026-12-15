/**
 * Расстояние по поверхности Земли между двумя точками WGS 84 — формула гаверсинусов (Haversine).
 * Земля приближается сферой среднего радиуса R = 6 371 008,8 м (IUGG): для расстояний в масштабе города
 * погрешность относительно эллипсоида (PostGIS ::geography) не превышает ~0,2 %.
 */

export const EARTH_MEAN_RADIUS_M = 6_371_008.8;

export type GeoPoint = { lat: number; lon: number };

const toRad = (deg: number) => (deg * Math.PI) / 180;

/**
 * Гаверсинус угла θ: hav(θ) = sin²(θ / 2).
 * В отличие от закона косинусов не теряет точность на малых расстояниях (5–50 м — соседние подъезды).
 */
export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  const centralAngle = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_MEAN_RADIUS_M * centralAngle;
}

/** Округлённое до целых метров расстояние (соглашение проекта, ADR 0003). */
export function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  return Math.round(haversineMeters(a, b));
}
