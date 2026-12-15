import type {
  PlaceAddress,
  PlaceCategory,
  PlaceProvider,
  PlaceRole,
  RecentPlace,
  RecentPlaceUpsert,
  SavedPlace,
  SavedPlaceCreate,
  SavedPlaceUpdate,
  SearchFeedbackBody,
} from "@taxi/contracts";
import type { Clock } from "../../platform/clock";
import type { Sql } from "../../platform/db";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import { roundLatLon } from "./providers/types";

type PlaceRow = {
  id: string;
  provider: PlaceProvider;
  providerRef: string;
  title: string;
  subtitle: string | null;
  address: PlaceAddress;
  category: PlaceCategory;
  lat: number;
  lon: number;
};

export async function upsertCanonicalPlace(
  sql: Sql,
  clock: Clock,
  input: {
    provider: PlaceProvider;
    providerRef: string;
    title: string;
    subtitle: string | null;
    address: PlaceAddress;
    category: PlaceCategory;
    location: { lat: number; lon: number };
  },
): Promise<PlaceRow> {
  const now = clock.now();
  const id = newId();
  const loc = roundLatLon(input.location);

  const [row] = await sql<PlaceRow[]>`
    insert into geo.places (id, provider, provider_ref, title, subtitle, address, category, location, created_at, updated_at)
    values (
      ${id}::uuid,
      ${input.provider},
      ${input.providerRef},
      ${input.title},
      ${input.subtitle},
      ${sql.json(input.address)},
      ${input.category},
      ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)::geography,
      ${now},
      ${now}
    )
    on conflict (provider, provider_ref) do update set
      title      = excluded.title,
      subtitle   = excluded.subtitle,
      address    = excluded.address,
      category   = excluded.category,
      location   = excluded.location,
      updated_at = excluded.updated_at
    returning
      id,
      provider,
      provider_ref as "providerRef",
      title,
      subtitle,
      address,
      category,
      round(ST_Y(location::geometry)::numeric, 6)::float8 as lat,
      round(ST_X(location::geometry)::numeric, 6)::float8 as lon
  `;
  if (!row) throw new Error("Не удалось сохранить место в geo.places");
  return row;
}

export async function findCanonicalPlace(
  sql: Sql,
  provider: PlaceProvider,
  providerRef: string,
): Promise<PlaceRow | null> {
  const [row] = await sql<PlaceRow[]>`
    select
      id,
      provider,
      provider_ref as "providerRef",
      title,
      subtitle,
      address,
      category,
      round(ST_Y(location::geometry)::numeric, 6)::float8 as lat,
      round(ST_X(location::geometry)::numeric, 6)::float8 as lon
    from geo.places
    where provider = ${provider} and provider_ref = ${providerRef}
    limit 1
  `;
  return row ?? null;
}

type SavedRow = {
  id: string;
  kind: SavedPlace["kind"];
  label: string | null;
  placeId: string | null;
  title: string;
  subtitle: string | null;
  lat: number;
  lon: number;
  entrance: string | null;
  driverComment: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function mapSavedRow(r: SavedRow): SavedPlace {
  return {
    id: r.id,
    kind: r.kind,
    label: r.label,
    placeId: r.placeId,
    title: r.title,
    subtitle: r.subtitle,
    location: { lat: r.lat, lon: r.lon },
    entrance: r.entrance,
    driverComment: r.driverComment,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
  };
}

export async function listSavedPlaces(sql: Sql, userId: string): Promise<SavedPlace[]> {
  const rows = await sql<SavedRow[]>`
    select
      id,
      kind,
      label,
      place_id as "placeId",
      title,
      subtitle,
      round(ST_Y(location::geometry)::numeric, 6)::float8 as lat,
      round(ST_X(location::geometry)::numeric, 6)::float8 as lon,
      entrance,
      driver_comment as "driverComment",
      created_at as "createdAt",
      updated_at as "updatedAt"
    from geo.saved_places
    where user_id = ${userId}::uuid
    order by
      case kind when 'home' then 1 when 'work' then 2 else 3 end,
      created_at desc
  `;
  return rows.map(mapSavedRow);
}

export async function createSavedPlace(
  sql: Sql,
  clock: Clock,
  userId: string,
  body: SavedPlaceCreate,
): Promise<SavedPlace> {
  const now = clock.now();
  const id = newId();
  const loc = roundLatLon(body.location);

  try {
    const [row] = await sql<SavedRow[]>`
      insert into geo.saved_places (
        id, user_id, kind, label, place_id, title, subtitle, location, entrance, driver_comment, created_at, updated_at
      )
      values (
        ${id}::uuid,
        ${userId}::uuid,
        ${body.kind},
        ${body.label ?? null},
        ${body.placeId ?? null},
        ${body.title},
        ${body.subtitle ?? null},
        ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)::geography,
        ${body.entrance ?? null},
        ${body.driverComment ?? null},
        ${now},
        ${now}
      )
      returning
        id,
        kind,
        label,
        place_id as "placeId",
        title,
        subtitle,
        round(ST_Y(location::geometry)::numeric, 6)::float8 as lat,
        round(ST_X(location::geometry)::numeric, 6)::float8 as lon,
        entrance,
        driver_comment as "driverComment",
        created_at as "createdAt",
        updated_at as "updatedAt"
    `;
    if (!row) throw new Error("Не удалось создать сохранённое место");
    return mapSavedRow(row);
  } catch (err) {
    const pgCode = (err as { code?: string }).code;
    if (pgCode === "23505") {
      const kindTitle = body.kind === "home" ? "Дом" : "Работа";
      throw new DomainError(
        "SAVED_PLACE_KIND_TAKEN",
        `Место «${kindTitle}» уже сохранено — обновите существующее через PATCH или удалите его`,
        409,
        { kind: body.kind },
      );
    }
    throw err;
  }
}

export async function updateSavedPlace(
  sql: Sql,
  clock: Clock,
  userId: string,
  placeId: string,
  patch: SavedPlaceUpdate,
): Promise<SavedPlace> {
  // Сначала читаем запись СВОЕГО пользователя: чужой id → 404 (не раскрываем факт существования, §2.4)
  const [existing] = await sql<SavedRow[]>`
    select
      id,
      kind,
      label,
      place_id as "placeId",
      title,
      subtitle,
      round(ST_Y(location::geometry)::numeric, 6)::float8 as lat,
      round(ST_X(location::geometry)::numeric, 6)::float8 as lon,
      entrance,
      driver_comment as "driverComment",
      created_at as "createdAt",
      updated_at as "updatedAt"
    from geo.saved_places
    where id = ${placeId}::uuid and user_id = ${userId}::uuid
    limit 1
  `;
  if (!existing) {
    throw new DomainError("NOT_FOUND", "Сохранённое место не найдено", 404);
  }

  const nextLoc = patch.location ? roundLatLon(patch.location) : { lat: existing.lat, lon: existing.lon };
  const nextLabel = patch.label !== undefined ? patch.label : existing.label;
  const nextPlaceRef = patch.placeId !== undefined ? patch.placeId : existing.placeId;
  const nextTitle = patch.title !== undefined ? patch.title : existing.title;
  const nextSubtitle = patch.subtitle !== undefined ? patch.subtitle : existing.subtitle;
  const nextEntrance = patch.entrance !== undefined ? patch.entrance : existing.entrance;
  const nextComment = patch.driverComment !== undefined ? patch.driverComment : existing.driverComment;
  const now = clock.now();

  const [updated] = await sql<SavedRow[]>`
    update geo.saved_places set
      label          = ${nextLabel},
      place_id       = ${nextPlaceRef},
      title          = ${nextTitle},
      subtitle       = ${nextSubtitle},
      location       = ST_SetSRID(ST_MakePoint(${nextLoc.lon}, ${nextLoc.lat}), 4326)::geography,
      entrance       = ${nextEntrance},
      driver_comment = ${nextComment},
      updated_at     = ${now}
    where id = ${placeId}::uuid and user_id = ${userId}::uuid
    returning
      id,
      kind,
      label,
      place_id as "placeId",
      title,
      subtitle,
      round(ST_Y(location::geometry)::numeric, 6)::float8 as lat,
      round(ST_X(location::geometry)::numeric, 6)::float8 as lon,
      entrance,
      driver_comment as "driverComment",
      created_at as "createdAt",
      updated_at as "updatedAt"
  `;
  if (!updated) throw new DomainError("NOT_FOUND", "Сохранённое место не найдено", 404);
  return mapSavedRow(updated);
}

export async function deleteSavedPlace(sql: Sql, userId: string, placeId: string): Promise<void> {
  const rows = await sql`
    delete from geo.saved_places
    where id = ${placeId}::uuid and user_id = ${userId}::uuid
    returning id
  `;
  if (rows.length === 0) {
    throw new DomainError("NOT_FOUND", "Сохранённое место не найдено", 404);
  }
}

type RecentRow = {
  placeKey: string;
  role: PlaceRole;
  title: string;
  subtitle: string | null;
  lat: number;
  lon: number;
  useCount: number;
  lastUsedAt: Date;
};

function mapRecentRow(r: RecentRow): RecentPlace {
  return {
    placeKey: r.placeKey,
    role: r.role,
    title: r.title,
    subtitle: r.subtitle,
    location: { lat: r.lat, lon: r.lon },
    useCount: Number(r.useCount),
    lastUsedAt: new Date(r.lastUsedAt).toISOString(),
  };
}

export async function listRecentPlaces(
  sql: Sql,
  userId: string,
  role: PlaceRole,
  limit: number,
): Promise<RecentPlace[]> {
  const rows = await sql<RecentRow[]>`
    select
      place_key as "placeKey",
      role,
      title,
      subtitle,
      round(ST_Y(location::geometry)::numeric, 6)::float8 as lat,
      round(ST_X(location::geometry)::numeric, 6)::float8 as lon,
      use_count as "useCount",
      last_used_at as "lastUsedAt"
    from geo.recent_places
    where user_id = ${userId}::uuid and role = ${role}
    order by last_used_at desc
    limit ${limit}
  `;
  return rows.map(mapRecentRow);
}

const MAX_RECENT_PER_ROLE = 20;

export async function upsertRecentPlace(
  sql: Sql,
  clock: Clock,
  userId: string,
  body: RecentPlaceUpsert,
): Promise<RecentPlace> {
  const now = clock.now();
  const loc = roundLatLon(body.location);

  const [row] = await sql<RecentRow[]>`
    insert into geo.recent_places (user_id, place_key, role, title, subtitle, location, use_count, last_used_at)
    values (
      ${userId}::uuid,
      ${body.placeKey},
      ${body.role},
      ${body.title},
      ${body.subtitle ?? null},
      ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)::geography,
      1,
      ${now}
    )
    on conflict (user_id, place_key, role) do update set
      title        = excluded.title,
      subtitle     = excluded.subtitle,
      location     = excluded.location,
      use_count    = geo.recent_places.use_count + 1,
      last_used_at = excluded.last_used_at
    returning
      place_key as "placeKey",
      role,
      title,
      subtitle,
      round(ST_Y(location::geometry)::numeric, 6)::float8 as lat,
      round(ST_X(location::geometry)::numeric, 6)::float8 as lon,
      use_count as "useCount",
      last_used_at as "lastUsedAt"
  `;
  if (!row) throw new Error("Не удалось обновить недавнее место");

  // Держим ровно последние 20 адресов на каждую роль (pickup / dropoff)
  await sql`
    delete from geo.recent_places
    where user_id = ${userId}::uuid
      and role = ${body.role}
      and place_key not in (
        select place_key
        from geo.recent_places
        where user_id = ${userId}::uuid and role = ${body.role}
        order by last_used_at desc
        limit ${MAX_RECENT_PER_ROLE}
      )
  `;

  return mapRecentRow(row);
}

export async function recordSearchFeedback(
  sql: Sql,
  clock: Clock,
  userId: string,
  body: SearchFeedbackBody,
): Promise<void> {
  await sql`
    insert into geo.search_feedback (
      session_id, user_id, query_norm, provider, result_count, selected_rank, latency_ms, created_at
    )
    values (
      ${body.sessionId}::uuid,
      ${userId}::uuid,
      ${body.queryNorm},
      ${body.provider},
      ${body.resultCount},
      ${body.selectedRank},
      ${body.latencyMs},
      ${clock.now()}
    )
  `;
}

export async function getSearchQualityStats(sql: Sql): Promise<{
  totalSessions: number;
  abandonedRate: number;
  mrr: number | null;
}> {
  const [row] = await sql<
    {
      total: number;
      abandoned: number;
      mrr: number | null;
    }[]
  >`
    select
      count(*)::int as total,
      count(*) filter (where selected_rank is null)::int as abandoned,
      round(avg(case when selected_rank is not null then 1.0 / selected_rank else null end)::numeric, 4)::float8 as mrr
    from geo.search_feedback
  `;
  const total = row?.total ?? 0;
  if (total === 0) {
    return { totalSessions: 0, abandonedRate: 0, mrr: null };
  }
  return {
    totalSessions: total,
    abandonedRate: Math.round(((row?.abandoned ?? 0) / total) * 10000) / 10000,
    mrr: row?.mrr ?? null,
  };
}
