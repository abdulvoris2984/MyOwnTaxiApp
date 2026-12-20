import { z } from "zod";
import { LatLon } from "./common";

/**
 * Статус доступности водителя на линии (не путать со статусом анкеты из Фазы 4 и статусом заказа).
 * Статусы offered / assigned / on_trip зарезервированы для Фаз 8–9.
 */
export const DriverAvailabilityStatus = z.enum([
  "offline",
  "online",
  "paused",
  "stale",
  "offered",
  "assigned",
  "on_trip",
]);
export type DriverAvailabilityStatus = z.infer<typeof DriverAvailabilityStatus>;

export const ShiftEndReason = z.enum(["manual", "stale_timeout", "admin", "recovered", "device_replaced", "left_area"]);
export type ShiftEndReason = z.infer<typeof ShiftEndReason>;

export const LocationSource = z.enum(["gps", "sim", "manual"]);
export type LocationSource = z.infer<typeof LocationSource>;

/** Битовые флаги качества точки в tracking.location_points.flags */
export const LOCATION_FLAGS = {
  OUTLIER: 1,
  LOW_ACCURACY: 2,
  LATE: 4,
  STATIONARY: 8,
} as const;

export const LocationPointInput = z.object({
  seq: z.number().int().nonnegative(),
  lat: z.number().min(-85).max(85),
  lon: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(10_000),
  speedMps: z.number().min(0).max(150).nullable().optional(),
  headingDeg: z.number().min(0).max(360).nullable().optional(),
  deviceTs: z.iso.datetime(),
  late: z.boolean().optional(),
  source: LocationSource.optional(),
});
export type LocationPointInput = z.infer<typeof LocationPointInput>;

/** WS C → S (без ack): пачка 1–5 координат от водителя. */
export const DriverLocationUpdatePayload = z.object({
  v: z.literal(1).default(1),
  deviceSessionId: z.uuid(),
  points: z.array(LocationPointInput).min(1).max(5),
});
export type DriverLocationUpdatePayload = z.infer<typeof DriverLocationUpdatePayload>;

export const LocationRejectReason = z.enum([
  "OUT_OF_ORDER",
  "TELEPORT",
  "LOW_ACCURACY",
  "NOT_ONLINE",
  "DEVICE_NOT_ACTIVE",
]);
export type LocationRejectReason = z.infer<typeof LocationRejectReason>;

/** WS C → S (с ack): подписка пассажира на видимую область карты. */
export const MapViewportSetCommand = z.object({
  commandId: z.uuid(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  zoom: z.number().min(0).max(22),
});
export type MapViewportSetCommand = z.infer<typeof MapViewportSetCommand>;

/** Обезличенная машина для пассажира (псевдоним pid, округлённые координаты). */
export const NearbyCar = z.object({
  pid: z.string().min(6).max(32),
  lat: z.number(),
  lon: z.number(),
  bearing: z.number(),
  speedMps: z.number().optional(),
  vehicleClass: z.string(),
  ts: z.number().int(),
  distanceM: z.number().int().nonnegative().optional(),
});
export type NearbyCar = z.infer<typeof NearbyCar>;

export const DriversNearbyBatch = z.object({
  ts: z.number().int(),
  updates: z.array(NearbyCar),
  removed: z.array(z.string()),
});
export type DriversNearbyBatch = z.infer<typeof DriversNearbyBatch>;

export const DriversDensityPayload = z.object({
  res: z.number().int(),
  cells: z.array(z.object({ h3: z.string(), count: z.number().int().nonnegative() })),
});
export type DriversDensityPayload = z.infer<typeof DriversDensityPayload>;

// --- REST: смены и состояние водителя ---

export const StartShiftBody = z.object({
  vehicleId: z.uuid().optional(),
  location: z.object({
    lat: z.number().min(-85).max(85),
    lon: z.number().min(-180).max(180),
    accuracyM: z.number().min(0).max(500).default(15),
    deviceTs: z.iso.datetime(),
  }),
});
export type StartShiftBody = z.infer<typeof StartShiftBody>;

export const StartShiftResponse = z.object({
  shiftId: z.uuid(),
  deviceSessionId: z.uuid(),
  status: DriverAvailabilityStatus,
  vehicleId: z.uuid(),
  vehicleClass: z.string(),
  sendIntervalMs: z.number().int().positive(),
  startedAt: z.iso.datetime(),
});
export type StartShiftResponse = z.infer<typeof StartShiftResponse>;

export const EndShiftResponse = z.object({
  shiftId: z.uuid(),
  onlineSeconds: z.number().int().nonnegative(),
  endReason: ShiftEndReason,
  endedAt: z.iso.datetime(),
});
export type EndShiftResponse = z.infer<typeof EndShiftResponse>;

export const TakeoverShiftResponse = z.object({
  shiftId: z.uuid(),
  deviceSessionId: z.uuid(),
  status: DriverAvailabilityStatus,
  sendIntervalMs: z.number().int().positive(),
});
export type TakeoverShiftResponse = z.infer<typeof TakeoverShiftResponse>;

export const DriverStateResponse = z.object({
  status: DriverAvailabilityStatus,
  shiftId: z.uuid().nullable(),
  vehicleId: z.uuid().nullable(),
  vehicleClass: z.string().nullable(),
  deviceSessionId: z.uuid().nullable(),
  sendIntervalMs: z.number().int().positive(),
  startedAt: z.iso.datetime().nullable(),
  lastLocation: LatLon.extend({
    accuracyM: z.number(),
    speedMps: z.number(),
    headingDeg: z.number(),
    receivedAt: z.iso.datetime(),
  }).nullable(),
});
export type DriverStateResponse = z.infer<typeof DriverStateResponse>;

export const DriverShiftItem = z.object({
  id: z.uuid(),
  vehicleId: z.uuid(),
  vehicleClass: z.string(),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  endReason: ShiftEndReason.nullable(),
  onlineSeconds: z.number().int().nonnegative().nullable(),
});
export type DriverShiftItem = z.infer<typeof DriverShiftItem>;

export const DriverShiftListResponse = z.object({
  items: z.array(DriverShiftItem),
});
export type DriverShiftListResponse = z.infer<typeof DriverShiftListResponse>;

// --- REST: ближайшие машины для пассажира ---

export const NearbyDriversQuery = z.object({
  lat: z.coerce.number().min(-85).max(85),
  lon: z.coerce.number().min(-180).max(180),
  class: z.string().min(1).default("econom"),
  limit: z.coerce.number().int().min(1).max(30).default(10),
});
export type NearbyDriversQuery = z.infer<typeof NearbyDriversQuery>;

export const NearbyDriversResponse = z.object({
  cars: z.array(NearbyCar),
  nearestEtaS: z.number().int().nonnegative().nullable(),
  count: z.number().int().nonnegative(),
});
export type NearbyDriversResponse = z.infer<typeof NearbyDriversResponse>;

// --- REST: админ и dev трекинг ---

export const AdminLiveDriver = z.object({
  driverId: z.uuid(),
  shiftId: z.uuid(),
  status: DriverAvailabilityStatus,
  vehicleClass: z.string(),
  lat: z.number(),
  lon: z.number(),
  headingDeg: z.number(),
  speedMps: z.number(),
  accuracyM: z.number(),
  cellR9: z.string(),
  receivedAt: z.iso.datetime(),
});
export type AdminLiveDriver = z.infer<typeof AdminLiveDriver>;

export const AdminLiveDriversResponse = z.object({
  items: z.array(AdminLiveDriver),
  total: z.number().int().nonnegative(),
});
export type AdminLiveDriversResponse = z.infer<typeof AdminLiveDriversResponse>;

export const AdminDriverTrackQuery = z.object({
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  match: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
});

export const AdminDriverTrackResponse = z.object({
  driverId: z.uuid(),
  raw: z.object({ type: z.literal("LineString"), coordinates: z.array(z.tuple([z.number(), z.number()])) }),
  filtered: z.object({ type: z.literal("LineString"), coordinates: z.array(z.tuple([z.number(), z.number()])) }),
  matched: z.object({
    type: z.literal("MultiLineString"),
    coordinates: z.array(z.array(z.tuple([z.number(), z.number()]))),
  }),
  confidence: z.array(z.number()),
  points: z.number().int().nonnegative(),
  rejected: z.object({
    teleport: z.number().int().nonnegative(),
    lowAccuracy: z.number().int().nonnegative(),
    late: z.number().int().nonnegative(),
  }),
});
export type AdminDriverTrackResponse = z.infer<typeof AdminDriverTrackResponse>;

export const AdminForceOfflineBody = z.object({
  reason: z.string().trim().min(1).max(300).default("Принудительное снятие с линии администратором"),
});

export const DevTrackingStatsResponse = z.object({
  updatesPerSec: z.number(),
  rejectedPerSec: z.object({
    teleport: z.number(),
    outOfOrder: z.number(),
    lowAccuracy: z.number(),
    deviceNotActive: z.number(),
  }),
  historyBuffer: z.number().int().nonnegative(),
  lastFlushMs: z.number().nonnegative(),
  luaP95Ms: z.number().nonnegative(),
  onlineDrivers: z.number().int().nonnegative(),
});
export type DevTrackingStatsResponse = z.infer<typeof DevTrackingStatsResponse>;
