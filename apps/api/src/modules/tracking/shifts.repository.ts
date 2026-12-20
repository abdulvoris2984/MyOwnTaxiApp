import type { DriverShiftItem, ShiftEndReason } from "@taxi/contracts";
import type { Sql } from "../../platform/db";

export type OpenShiftRow = {
  id: string;
  driverId: string;
  vehicleId: string;
  vehicleClass: string;
  serviceAreaId: string;
  startedAt: Date;
  deviceSessionId: string;
};

export async function findOpenShift(sql: Sql, driverId: string): Promise<OpenShiftRow | null> {
  const [row] = await sql<OpenShiftRow[]>`
    select
      id,
      driver_id as "driverId",
      vehicle_id as "vehicleId",
      vehicle_class as "vehicleClass",
      service_area_id as "serviceAreaId",
      started_at as "startedAt",
      device_session_id as "deviceSessionId"
    from tracking.driver_shifts
    where driver_id = ${driverId}::uuid and ended_at is null
    limit 1
  `;
  return row ?? null;
}

export async function insertShift(
  sql: Sql,
  input: {
    id: string;
    driverId: string;
    vehicleId: string;
    vehicleClass: string;
    serviceAreaId: string;
    deviceSessionId: string;
    lat: number;
    lon: number;
    now: Date;
  },
): Promise<void> {
  await sql`
    insert into tracking.driver_shifts (
      id, driver_id, vehicle_id, vehicle_class, service_area_id,
      started_at, start_location, device_session_id
    )
    values (
      ${input.id}::uuid,
      ${input.driverId}::uuid,
      ${input.vehicleId}::uuid,
      ${input.vehicleClass},
      ${input.serviceAreaId}::uuid,
      ${input.now},
      ST_SetSRID(ST_MakePoint(${input.lon}, ${input.lat}), 4326)::geography,
      ${input.deviceSessionId}::uuid
    )
  `;
}

export async function closeShift(
  sql: Sql,
  input: {
    shiftId: string;
    endReason: ShiftEndReason;
    endLat?: number | null;
    endLon?: number | null;
    now: Date;
  },
): Promise<{ onlineSeconds: number } | null> {
  const [row] = await sql<{ onlineSeconds: number }[]>`
    update tracking.driver_shifts
    set
      ended_at = ${input.now},
      end_reason = ${input.endReason},
      end_location = ${
        input.endLat != null && input.endLon != null
          ? sql`ST_SetSRID(ST_MakePoint(${input.endLon}, ${input.endLat}), 4326)::geography`
          : sql`end_location`
      },
      online_seconds = greatest(0, extract(epoch from (${input.now} - started_at))::integer)
    where id = ${input.shiftId}::uuid and ended_at is null
    returning online_seconds as "onlineSeconds"
  `;
  return row ?? null;
}

export async function updateShiftDeviceSession(sql: Sql, shiftId: string, deviceSessionId: string): Promise<void> {
  await sql`
    update tracking.driver_shifts
    set device_session_id = ${deviceSessionId}::uuid
    where id = ${shiftId}::uuid and ended_at is null
  `;
}

export async function recordStatusEvent(
  sql: Sql,
  input: {
    driverId: string;
    shiftId: string | null;
    fromStatus: string;
    toStatus: string;
    reason: string;
    at: Date;
  },
): Promise<void> {
  await sql`
    insert into tracking.driver_status_events (driver_id, shift_id, from_status, to_status, reason, at)
    values (
      ${input.driverId}::uuid,
      ${input.shiftId ? sql`${input.shiftId}::uuid` : sql`null`},
      ${input.fromStatus},
      ${input.toStatus},
      ${input.reason},
      ${input.at}
    )
  `;
}

export async function listDriverShifts(sql: Sql, driverId: string, limit = 20): Promise<DriverShiftItem[]> {
  const rows = await sql<
    Array<{
      id: string;
      vehicleId: string;
      vehicleClass: string;
      startedAt: Date;
      endedAt: Date | null;
      endReason: ShiftEndReason | null;
      onlineSeconds: number | null;
    }>
  >`
    select
      id,
      vehicle_id as "vehicleId",
      vehicle_class as "vehicleClass",
      started_at as "startedAt",
      ended_at as "endedAt",
      end_reason as "endReason",
      online_seconds as "onlineSeconds"
    from tracking.driver_shifts
    where driver_id = ${driverId}::uuid
    order by started_at desc
    limit ${limit}
  `;

  return rows.map((r) => ({
    id: r.id,
    vehicleId: r.vehicleId,
    vehicleClass: r.vehicleClass,
    startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt ? r.endedAt.toISOString() : null,
    endReason: r.endReason,
    onlineSeconds: r.onlineSeconds,
  }));
}

export type TrackPointRow = {
  recordedAt: Date;
  rawLon: number;
  rawLat: number;
  filteredLon: number | null;
  filteredLat: number | null;
  accuracyM: number;
  flags: number;
};

export async function loadDriverTrackPoints(
  sql: Sql,
  input: { driverId: string; from: Date; to: Date; limit?: number },
): Promise<TrackPointRow[]> {
  return sql<TrackPointRow[]>`
    select
      recorded_at as "recordedAt",
      ST_X(location::geometry) as "rawLon",
      ST_Y(location::geometry) as "rawLat",
      case when filtered_location is not null then ST_X(filtered_location::geometry) else null end as "filteredLon",
      case when filtered_location is not null then ST_Y(filtered_location::geometry) else null end as "filteredLat",
      accuracy_m as "accuracyM",
      flags
    from tracking.location_points
    where driver_id = ${input.driverId}::uuid
      and recorded_at >= ${input.from}
      and recorded_at <= ${input.to}
    order by recorded_at asc, device_seq asc
    limit ${input.limit ?? 2000}
  `;
}
