import type { GeoPoint } from "./distance";

/**
 * Алгоритм трассировки луча (Ray Casting): выпускаем горизонтальный луч из точки на восток (+lon)
 * и считаем пересечения с рёбрами кольца. Нечётное число пересечений — точка внутри кольца.
 * Координаты кольца — в порядке GeoJSON: [lon, lat].
 */
export function isPointInRing(point: GeoPoint, ring: readonly (readonly [number, number])[]): boolean {
  let inside = false;
  const x = point.lon;
  const y = point.lat;

  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i];
    const pj = ring[j];
    if (!pi || !pj) continue;
    const [xi, yi] = pi;
    const [xj, yj] = pj;

    // Точка лежит точно в вершине
    if (xi === x && yi === y) return true;

    const straddlesLat = yi > y !== yj > y;
    if (straddlesLat) {
      const intersectLon = ((xj - xi) * (y - yi)) / (yj - yi) + xi;
      if (intersectLon === x) return true; // на ребре
      if (x < intersectLon) inside = !inside;
    }
  }
  return inside;
}

/** Полигон с возможными «дырками»: внутри внешнего кольца [0] и ни в одной дырке [1..n]. */
export function isPointInPolygon(point: GeoPoint, rings: readonly (readonly (readonly [number, number])[])[]): boolean {
  const outer = rings[0];
  if (!outer || !isPointInRing(point, outer)) return false;
  for (let i = 1; i < rings.length; i++) {
    const hole = rings[i];
    if (hole && isPointInRing(point, hole)) return false;
  }
  return true;
}

/** MultiPolygon GeoJSON: точка внутри, если попадает хотя бы в один полигон. */
export function isPointInMultiPolygon(
  point: GeoPoint,
  multiPolygon: readonly (readonly (readonly (readonly [number, number])[])[])[],
): boolean {
  return multiPolygon.some((poly) => isPointInPolygon(point, poly));
}
