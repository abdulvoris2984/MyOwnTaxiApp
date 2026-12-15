import { z } from "zod";
import { LatLon } from "./common";

export const RouteBbox = z.tuple([z.number(), z.number(), z.number(), z.number()]);
export type RouteBbox = z.infer<typeof RouteBbox>;

export const ApproachMode = z.enum(["curb", "unrestricted"]);
export type ApproachMode = z.infer<typeof ApproachMode>;

/** POST /api/v1/routing/snap */
export const SnapRequestBody = z.object({
  point: LatLon,
  purpose: z.enum(["pickup", "dropoff"]).default("pickup"),
});
export type SnapRequestBody = z.infer<typeof SnapRequestBody>;

export const SnapResponse = z.object({
  snapped: LatLon,
  distanceM: z.number().int().nonnegative(),
  roadName: z.string().nullable(),
  warning: z.string().nullable(),
});
export type SnapResponse = z.infer<typeof SnapResponse>;

export const RouteStepItem = z.object({
  instruction: z.string(),
  roadName: z.string().nullable(),
  maneuverType: z.string(),
  modifier: z.string().nullable(),
  distanceM: z.number().int().nonnegative(),
  durationS: z.number().int().nonnegative(),
  location: LatLon,
});
export type RouteStepItem = z.infer<typeof RouteStepItem>;

export const RouteCandidate = z.object({
  id: z.string().min(1),
  distanceM: z.number().int().nonnegative(),
  durationS: z.number().int().nonnegative(),
  etaS: z.number().int().nonnegative(),
  etaFactor: z.number().positive(),
  etaLabel: z.string().nullable(),
  /** Геометрия ВСЕГДА в формате Google Encoded Polyline с точностью 10^-6 (polyline6). */
  polyline6: z.string().min(1),
  bbox: RouteBbox,
  summary: z.string(),
  steps: z.array(RouteStepItem).optional(),
});
export type RouteCandidate = z.infer<typeof RouteCandidate>;

export const SnappedEndpoint = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  distanceM: z.number().int().nonnegative(),
  roadName: z.string().nullable(),
});
export type SnappedEndpoint = z.infer<typeof SnappedEndpoint>;

/** POST /api/v1/routing/route */
export const RouteRequestBody = z.object({
  pickup: LatLon,
  dropoff: LatLon,
  alternatives: z.boolean().default(true),
  steps: z.boolean().default(false),
  approach: ApproachMode.default("curb"),
});
export type RouteRequestBody = z.infer<typeof RouteRequestBody>;

export const RouteResponse = z.object({
  routes: z.array(RouteCandidate).min(1),
  snapped: z.object({
    pickup: SnappedEndpoint,
    dropoff: SnappedEndpoint,
  }),
  warnings: z.array(z.string()),
  approximate: z.boolean(),
  graphVersion: z.string(),
  cached: z.boolean(),
  tookMs: z.number().int().nonnegative(),
});
export type RouteResponse = z.infer<typeof RouteResponse>;

/** Dev: POST /api/v1/dev/routing/table — матрица времени подачи (/table vs N вызовов /route) */
export const DevTableRequestBody = z.object({
  sources: z.array(LatLon).min(1).max(50),
  destinations: z.array(LatLon).min(1).max(20),
  compareWithIndividualRoutes: z.boolean().default(false),
});
export type DevTableRequestBody = z.infer<typeof DevTableRequestBody>;

export const DevTableResponse = z.object({
  durationsS: z.array(z.array(z.number().int().nonnegative().nullable())),
  distancesM: z.array(z.array(z.number().int().nonnegative().nullable())),
  tableTookMs: z.number().int().nonnegative(),
  individualRoutesTookMs: z.number().int().nonnegative().nullable(),
  individualDurationsS: z.array(z.number().int().nonnegative().nullable()).nullable(),
  graphVersion: z.string(),
});
export type DevTableResponse = z.infer<typeof DevTableResponse>;

/** Dev: POST /api/v1/dev/routing/inspect — сравнение full vs simplified геометрии и сырого ответа OSRM */
export const DevRouteInspectBody = z.object({
  pickup: LatLon,
  dropoff: LatLon,
  approach: ApproachMode.default("curb"),
  alternatives: z.boolean().default(true),
});
export type DevRouteInspectBody = z.infer<typeof DevRouteInspectBody>;

export const DevRouteInspectResponse = z.object({
  rawOsrm: z.unknown(),
  fullVertexCount: z.number().int().nonnegative(),
  simplifiedVertexCount: z.number().int().nonnegative(),
  normalized: RouteResponse,
});
export type DevRouteInspectResponse = z.infer<typeof DevRouteInspectResponse>;

/** Dev: GET /api/v1/dev/routing/health */
export const DevRoutingHealthResponse = z.object({
  baseUrl: z.string(),
  graphVersion: z.string(),
  state: z.enum(["closed", "open", "half-open"]),
  failures: z.number().int().nonnegative(),
  p50Ms: z.number().int().nonnegative().nullable(),
  p95Ms: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  openedUntil: z.iso.datetime().nullable(),
});
export type DevRoutingHealthResponse = z.infer<typeof DevRoutingHealthResponse>;
