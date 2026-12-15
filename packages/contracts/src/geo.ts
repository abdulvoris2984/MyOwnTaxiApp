import { z } from "zod";
import { LatLon } from "./common";

/** Позиция GeoJSON: ВСЕГДА [lon, lat] (RFC 7946) — в отличие от нашего объекта LatLon. */
const Position = z.tuple([z.number(), z.number()]);

export const MultiPolygonGeometry = z.object({
  type: z.literal("MultiPolygon"),
  coordinates: z.array(z.array(z.array(Position))),
});

export const ServiceAreaFeature = z.object({
  type: z.literal("Feature"),
  id: z.uuid(),
  geometry: MultiPolygonGeometry,
  properties: z.object({
    code: z.string(),
    name: z.string(),
    timezone: z.string(),
    currency: z.string().length(3),
    defaultCenter: LatLon,
    defaultZoom: z.number(),
    /** [[запад, юг], [восток, север]] — прямоугольник, дальше которого камеру не пускаем */
    maxBounds: z.tuple([Position, Position]).nullable(),
  }),
});
export type ServiceAreaFeature = z.infer<typeof ServiceAreaFeature>;

/** GET /api/v1/geo/service-areas */
export const ServiceAreaCollection = z.object({
  type: z.literal("FeatureCollection"),
  features: z.array(ServiceAreaFeature),
});
export type ServiceAreaCollection = z.infer<typeof ServiceAreaCollection>;

/** GET /api/v1/geo/service-areas/resolve?lat=…&lon=… — query-строка приходит текстом, поэтому coerce */
export const ResolveQuery = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
});

export const ResolveResponse = z.discriminatedUnion("inside", [
  z.object({ inside: z.literal(true), serviceArea: z.object({ id: z.uuid(), code: z.string() }) }),
  z.object({
    inside: z.literal(false),
    nearest: z.object({ code: z.string(), distanceM: z.number().int().nonnegative() }).nullable(),
  }),
]);
export type ResolveResponse = z.infer<typeof ResolveResponse>;

/** GET /api/v1/config/map — откуда брать карту. Источник задаёт сервер (фича-флаг tiles.mode), фронт не пересобираем. */
export const TilesMode = z.enum(["openfreemap", "pmtiles"]);
export type TilesMode = z.infer<typeof TilesMode>;

export const MapConfig = z.object({
  tiles: z.object({ mode: TilesMode, pmtilesUrl: z.url().nullable() }),
  styles: z.object({ light: z.url(), dark: z.url() }),
  /** Переписать подписи на русский (для чужих стилей, где подписи двуязычные) */
  rewriteLabelsTo: z.string().nullable(),
  attribution: z.string(),
  minZoom: z.number(),
  maxZoom: z.number(),
});
export type MapConfig = z.infer<typeof MapConfig>;
