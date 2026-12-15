import type { ServiceAreaFeature } from "@taxi/contracts";
import booleanPointInPolygon from "@turf/boolean-point-in-polygon";

/**
 * Мгновенная подсказка на клиенте: внутри ли точка зоны (алгоритм ray casting внутри turf).
 * Окончательно решает сервер (PostGIS ST_Covers) — клиенту доверять нельзя.
 */
export function findZone(areas: ServiceAreaFeature[], lat: number, lon: number): ServiceAreaFeature | undefined {
  return areas.find((a) => booleanPointInPolygon([lon, lat], a.geometry));
}
