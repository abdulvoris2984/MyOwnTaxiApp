import type { ResolveResponse, ServiceAreaCollection, ServiceAreaFeature } from "@taxi/contracts";
import type { Sql } from "../../platform/db";

type Row = {
  id: string;
  code: string;
  name: string;
  timezone: string;
  currency: string;
  geometry: ServiceAreaFeature["geometry"];
  lon: number;
  lat: number;
  defaultZoom: number;
  maxBounds: [[number, number], [number, number]] | null;
};

/** Все активные зоны как GeoJSON FeatureCollection. ST_AsGeoJSON(…, 6) — 6 знаков после запятой (~0.11 м). */
export async function listServiceAreas(sql: Sql): Promise<ServiceAreaCollection> {
  const rows = await sql<Row[]>`
    select
      id, code, name, timezone, currency,
      ST_AsGeoJSON(boundary, 6)::json as geometry,
      ST_X(default_center) as lon,
      ST_Y(default_center) as lat,
      default_zoom as "defaultZoom",
      case when max_bounds is null then null else json_build_array(
        json_build_array(ST_XMin(max_bounds), ST_YMin(max_bounds)),
        json_build_array(ST_XMax(max_bounds), ST_YMax(max_bounds))
      ) end as "maxBounds"
    from geo.service_areas
    where is_active
    order by code
  `;
  return {
    type: "FeatureCollection",
    features: rows.map((r) => ({
      type: "Feature",
      id: r.id,
      geometry: r.geometry,
      properties: {
        code: r.code,
        name: r.name,
        timezone: r.timezone,
        currency: r.currency,
        defaultCenter: { lat: r.lat, lon: r.lon },
        defaultZoom: r.defaultZoom,
        maxBounds: r.maxBounds,
      },
    })),
  };
}

/**
 * Внутри ли точка зоны обслуживания.
 * ST_Covers считает точку НА границе внутренней (ST_Contains — нет). Индекс GiST сначала отбирает
 * зоны по ограничивающему прямоугольнику, потом проверяется точная геометрия.
 * Если не внутри — расстояние до ближайшей зоны в МЕТРАХ: для этого приводим к geography.
 */
export async function resolvePoint(sql: Sql, lat: number, lon: number): Promise<ResolveResponse> {
  const [inside] = await sql<{ id: string; code: string }[]>`
    select id, code
    from geo.service_areas
    where is_active and ST_Covers(boundary, ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326))
    limit 1
  `;
  if (inside) return { inside: true, serviceArea: inside };

  const [nearest] = await sql<{ code: string; distanceM: number }[]>`
    select
      code,
      round(ST_Distance(boundary::geography, ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography))::int
        as "distanceM"
    from geo.service_areas
    where is_active
    order by boundary <-> ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)
    limit 1
  `;
  return { inside: false, nearest: nearest ?? null };
}
