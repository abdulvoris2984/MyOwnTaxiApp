import type { AdminDriverListItem, DocumentKind, DriverDocument, DriverProfileStatus, Vehicle } from "@taxi/contracts";
import type { Sql } from "../../platform/db";
import { maskPhone } from "./phone";

export type ProfileRow = {
  userId: string;
  status: DriverProfileStatus;
  firstName: string;
  lastName: string;
  licenseNumberLast4: string | null;
  hasLicenseNumber: boolean;
  licenseExpiresAt: string | null;
  rejectReason: string | null;
  reviewedAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};

const PROFILE_COLUMNS = (sql: Sql) => sql`
  user_id as "userId",
  status,
  first_name as "firstName",
  last_name as "lastName",
  license_number_last4 as "licenseNumberLast4",
  (license_number_hash is not null) as "hasLicenseNumber",
  to_char(license_expires_at, 'YYYY-MM-DD') as "licenseExpiresAt",
  reject_reason as "rejectReason",
  reviewed_at as "reviewedAt",
  version,
  created_at as "createdAt",
  updated_at as "updatedAt"
`;

export async function findProfile(
  sql: Sql,
  userId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<ProfileRow | null> {
  const [row] = opts.forUpdate
    ? await sql<
        ProfileRow[]
      >`select ${PROFILE_COLUMNS(sql)} from identity.driver_profiles where user_id = ${userId}::uuid for update`
    : await sql<
        ProfileRow[]
      >`select ${PROFILE_COLUMNS(sql)} from identity.driver_profiles where user_id = ${userId}::uuid`;
  return row ?? null;
}

export async function insertProfile(
  sql: Sql,
  p: {
    userId: string;
    firstName: string;
    lastName: string;
    licenseLast4: string | null;
    licenseHash: Buffer | null;
    licenseExpiresAt: string | null;
    now: Date;
  },
): Promise<boolean> {
  const rows = await sql`
    insert into identity.driver_profiles (
      user_id, status, first_name, last_name, license_number_last4, license_number_hash, license_expires_at,
      version, created_at, updated_at
    ) values (
      ${p.userId}::uuid, 'draft', ${p.firstName}, ${p.lastName}, ${p.licenseLast4}, ${p.licenseHash},
      ${p.licenseExpiresAt}::date, 1, ${p.now}, ${p.now}
    )
    on conflict (user_id) do nothing
    returning user_id
  `;
  return rows.length > 0;
}

export async function updateProfileFields(
  sql: Sql,
  p: {
    userId: string;
    firstName?: string;
    lastName?: string;
    licenseLast4?: string;
    licenseHash?: Buffer;
    licenseExpiresAt?: string;
    now: Date;
  },
): Promise<void> {
  await sql`
    update identity.driver_profiles set
      first_name = coalesce(${p.firstName ?? null}, first_name),
      last_name = coalesce(${p.lastName ?? null}, last_name),
      license_number_last4 = coalesce(${p.licenseLast4 ?? null}, license_number_last4),
      license_number_hash = coalesce(${p.licenseHash ?? null}::bytea, license_number_hash),
      license_expires_at = coalesce(${p.licenseExpiresAt ?? null}::date, license_expires_at),
      updated_at = ${p.now}
    where user_id = ${p.userId}::uuid
  `;
}

/** Любое изменение «агрегата» водителя увеличивает version — так админ узнает, что смотрел устаревшую карточку. */
export async function bumpVersion(sql: Sql, userId: string, now: Date): Promise<number> {
  const [row] = await sql<{ version: number }[]>`
    update identity.driver_profiles set version = version + 1, updated_at = ${now}
    where user_id = ${userId}::uuid
    returning version
  `;
  return row?.version ?? 0;
}

/**
 * Смена статуса с оптимистичной блокировкой: UPDATE … WHERE version = $expected AND status = $from.
 * 0 обновлённых строк — профиль успел измениться (другой админ, сам водитель) → 409 CONCURRENT_MODIFICATION.
 */
export async function updateStatusOptimistic(
  sql: Sql,
  p: {
    userId: string;
    from: DriverProfileStatus;
    to: DriverProfileStatus;
    expectedVersion: number;
    now: Date;
    rejectReason?: string | null;
    reviewedBy?: string | null;
  },
): Promise<number | null> {
  const reviewed = p.reviewedBy !== undefined;
  const [row] = await sql<{ version: number }[]>`
    update identity.driver_profiles set
      status = ${p.to},
      version = version + 1,
      updated_at = ${p.now},
      reject_reason = ${p.to === "rejected" ? (p.rejectReason ?? null) : null},
      reviewed_by = case when ${reviewed} then ${p.reviewedBy ?? null}::uuid else reviewed_by end,
      reviewed_at = case when ${reviewed} then ${p.now}::timestamptz else reviewed_at end
    where user_id = ${p.userId}::uuid and version = ${p.expectedVersion} and status = ${p.from}
    returning version
  `;
  return row?.version ?? null;
}

type VehicleRow = Vehicle;

export async function listVehicles(sql: Sql, driverId: string): Promise<Vehicle[]> {
  return sql<VehicleRow[]>`
    select
      id, make, model, color, year::int as year,
      plate_normalized as "plateNormalized", plate_display as "plateDisplay",
      seats::int as seats, vehicle_class as "vehicleClass", status, is_current as "isCurrent"
    from identity.vehicles
    where driver_id = ${driverId}::uuid and status = 'active'
    order by created_at
  `;
}

export async function findVehicle(sql: Sql, driverId: string, vehicleId: string): Promise<Vehicle | null> {
  const [row] = await sql<VehicleRow[]>`
    select
      id, make, model, color, year::int as year,
      plate_normalized as "plateNormalized", plate_display as "plateDisplay",
      seats::int as seats, vehicle_class as "vehicleClass", status, is_current as "isCurrent"
    from identity.vehicles
    where id = ${vehicleId}::uuid and driver_id = ${driverId}::uuid and status = 'active'
  `;
  return row ?? null;
}

export async function insertVehicle(
  sql: Sql,
  v: {
    id: string;
    driverId: string;
    make: string;
    model: string;
    color: string;
    year: number;
    plateNormalized: string;
    plateDisplay: string;
    seats: number;
    vehicleClass: string;
    now: Date;
  },
): Promise<void> {
  // Первая машина водителя сразу становится текущей
  await sql`
    insert into identity.vehicles (
      id, driver_id, make, model, color, year, plate_normalized, plate_display, seats, vehicle_class,
      status, is_current, created_at, updated_at
    ) values (
      ${v.id}::uuid, ${v.driverId}::uuid, ${v.make}, ${v.model}, ${v.color}, ${v.year},
      ${v.plateNormalized}, ${v.plateDisplay}, ${v.seats}, ${v.vehicleClass}, 'active',
      not exists (select 1 from identity.vehicles where driver_id = ${v.driverId}::uuid and is_current),
      ${v.now}, ${v.now}
    )
  `;
}

export async function updateVehicle(
  sql: Sql,
  v: {
    id: string;
    driverId: string;
    make?: string;
    model?: string;
    color?: string;
    year?: number;
    plateNormalized?: string;
    plateDisplay?: string;
    seats?: number;
    vehicleClass?: string;
    now: Date;
  },
): Promise<boolean> {
  const rows = await sql`
    update identity.vehicles set
      make = coalesce(${v.make ?? null}, make),
      model = coalesce(${v.model ?? null}, model),
      color = coalesce(${v.color ?? null}, color),
      year = coalesce(${v.year ?? null}::smallint, year),
      plate_normalized = coalesce(${v.plateNormalized ?? null}, plate_normalized),
      plate_display = coalesce(${v.plateDisplay ?? null}, plate_display),
      seats = coalesce(${v.seats ?? null}::smallint, seats),
      vehicle_class = coalesce(${v.vehicleClass ?? null}, vehicle_class),
      updated_at = ${v.now}
    where id = ${v.id}::uuid and driver_id = ${v.driverId}::uuid and status = 'active'
    returning id
  `;
  return rows.length > 0;
}

/** Сменить текущую машину: сначала снять флаг со старой, потом поставить новой (уникальный частичный индекс). */
export async function setCurrentVehicle(sql: Sql, driverId: string, vehicleId: string, now: Date): Promise<void> {
  await sql`
    update identity.vehicles set is_current = false, updated_at = ${now}
    where driver_id = ${driverId}::uuid and is_current and id <> ${vehicleId}::uuid
  `;
  await sql`
    update identity.vehicles set is_current = true, updated_at = ${now}
    where driver_id = ${driverId}::uuid and id = ${vehicleId}::uuid
  `;
}

export async function setCurrentVehicleClass(
  sql: Sql,
  driverId: string,
  vehicleClass: string,
  now: Date,
): Promise<boolean> {
  const rows = await sql`
    update identity.vehicles set vehicle_class = ${vehicleClass}, updated_at = ${now}
    where driver_id = ${driverId}::uuid and is_current
    returning id
  `;
  return rows.length > 0;
}

type DocumentRow = Omit<DriverDocument, "uploadedAt"> & { uploadedAt: Date };

export async function listDocuments(sql: Sql, driverId: string): Promise<DriverDocument[]> {
  const rows = await sql<DocumentRow[]>`
    select
      id, kind, mime_type as "mimeType", size_bytes as "sizeBytes", status,
      to_char(expires_at, 'YYYY-MM-DD') as "expiresAt", uploaded_at as "uploadedAt"
    from identity.driver_documents
    where driver_id = ${driverId}::uuid
    order by uploaded_at desc
  `;
  return rows.map((r) => ({ ...r, uploadedAt: r.uploadedAt.toISOString() }));
}

export async function insertDocument(
  sql: Sql,
  d: {
    id: string;
    driverId: string;
    kind: DocumentKind;
    storageKey: string;
    mimeType: string;
    sizeBytes: number;
    sha256: Buffer;
    expiresAt: string | null;
    now: Date;
  },
): Promise<void> {
  await sql`
    insert into identity.driver_documents (
      id, driver_id, kind, storage_key, mime_type, size_bytes, sha256, status, expires_at, uploaded_at
    ) values (
      ${d.id}::uuid, ${d.driverId}::uuid, ${d.kind}, ${d.storageKey}, ${d.mimeType}, ${d.sizeBytes},
      ${d.sha256}, 'uploaded', ${d.expiresAt}::date, ${d.now}
    )
  `;
}

export async function findDocumentForAccess(
  sql: Sql,
  documentId: string,
): Promise<{ driverId: string; storageKey: string; mimeType: string } | null> {
  const [row] = await sql<{ driverId: string; storageKey: string; mimeType: string }[]>`
    select driver_id as "driverId", storage_key as "storageKey", mime_type as "mimeType"
    from identity.driver_documents
    where id = ${documentId}::uuid
  `;
  return row ?? null;
}

export async function acceptLatestDocuments(sql: Sql, driverId: string, now: Date): Promise<void> {
  await sql`
    update identity.driver_documents set status = 'accepted', reviewed_at = ${now}
    where driver_id = ${driverId}::uuid and status = 'uploaded'
  `;
}

/** Одобренные водители с просроченными правами или документами — кандидаты на автоматическую приостановку. */
export async function findApprovedWithExpiredDocuments(
  sql: Sql,
  today: string,
): Promise<{ userId: string; version: number }[]> {
  return sql<{ userId: string; version: number }[]>`
    select p.user_id as "userId", p.version
    from identity.driver_profiles p
    where p.status = 'approved'
      and (
        p.license_expires_at < ${today}::date
        or exists (
          select 1 from identity.driver_documents d
          where d.driver_id = p.user_id and d.status <> 'rejected' and d.expires_at < ${today}::date
        )
      )
  `;
}

export async function hasExpiredDocuments(sql: Sql, userId: string, today: string): Promise<boolean> {
  const [row] = await sql<{ expired: boolean }[]>`
    select (
      exists (select 1 from identity.driver_profiles where user_id = ${userId}::uuid and license_expires_at < ${today}::date)
      or exists (
        select 1 from identity.driver_documents
        where driver_id = ${userId}::uuid and status <> 'rejected' and expires_at < ${today}::date
      )
    ) as expired
  `;
  return row?.expired ?? false;
}

// --- Очередь заявок для админки: пагинация курсором (updated_at, user_id) ---

export function encodeCursor(updatedAt: Date, userId: string): string {
  return Buffer.from(`${updatedAt.toISOString()}|${userId}`).toString("base64url");
}

export function decodeCursor(cursor: string | undefined): { updatedAt: Date; userId: string } | null {
  if (!cursor) return null;
  const [ts, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const updatedAt = ts ? new Date(ts) : null;
  if (!updatedAt || Number.isNaN(updatedAt.getTime()) || !id || !/^[0-9a-f-]{36}$/.test(id)) return null;
  return { updatedAt, userId: id };
}

type QueueRow = {
  userId: string;
  firstName: string;
  lastName: string;
  status: DriverProfileStatus;
  phoneE164: string | null;
  updatedAt: Date;
  version: number;
  plateDisplay: string | null;
  make: string | null;
  model: string | null;
  vehicleClass: string | null;
  documentsCount: number;
};

/**
 * Курсор вместо OFFSET: «следующие N после (updated_at, user_id)» — стабильно, даже если очередь
 * меняется между страницами, и не замедляется на дальних страницах.
 */
export async function listDriverQueue(
  sql: Sql,
  q: { status: DriverProfileStatus; cursor: { updatedAt: Date; userId: string } | null; limit: number },
): Promise<{ items: AdminDriverListItem[]; next: { updatedAt: Date; userId: string } | null }> {
  const rows = await sql<QueueRow[]>`
    select
      p.user_id as "userId",
      p.first_name as "firstName",
      p.last_name as "lastName",
      p.status,
      u.phone_e164 as "phoneE164",
      p.updated_at as "updatedAt",
      p.version,
      v.plate_display as "plateDisplay",
      v.make,
      v.model,
      v.vehicle_class as "vehicleClass",
      (select count(*) from identity.driver_documents d where d.driver_id = p.user_id)::int as "documentsCount"
    from identity.driver_profiles p
    join identity.users u on u.id = p.user_id
    left join identity.vehicles v on v.driver_id = p.user_id and v.is_current
    where p.status = ${q.status}
      and (${q.cursor?.updatedAt ?? null}::timestamptz is null
           or (p.updated_at, p.user_id) > (${q.cursor?.updatedAt ?? null}::timestamptz, ${q.cursor?.userId ?? null}::uuid))
    order by p.updated_at, p.user_id
    limit ${q.limit + 1}
  `;
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      userId: r.userId,
      firstName: r.firstName,
      lastName: r.lastName,
      status: r.status,
      phoneMasked: maskPhone(r.phoneE164),
      updatedAt: r.updatedAt.toISOString(),
      version: r.version,
      vehicle:
        r.plateDisplay && r.make && r.model && r.vehicleClass
          ? { plateDisplay: r.plateDisplay, make: r.make, model: r.model, vehicleClass: r.vehicleClass }
          : null,
      documentsCount: r.documentsCount,
    })),
    next: rows.length > q.limit && last ? { updatedAt: last.updatedAt, userId: last.userId } : null,
  };
}
