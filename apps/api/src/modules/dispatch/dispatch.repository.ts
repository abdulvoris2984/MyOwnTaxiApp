import type {
  DispatchCandidateSnapshot,
  DispatchOfferRowDto,
  DispatchSessionStatus,
  DispatchStrategy,
  OfferStatus,
} from "@taxi/contracts";
import type { Sql } from "../../platform/db";

export type DispatchSessionRow = {
  orderId: string;
  status: DispatchSessionStatus;
  round: number;
  radiusM: number;
  excludedDriverIds: string[];
  offersCount: number;
  strategy: DispatchStrategy;
  fence: number;
  version: number;
  candidatesSnapshot: DispatchCandidateSnapshot[];
  startedAt: Date;
  completedAt: Date | null;
  nextStepAt: Date | null;
};

export type OfferRow = {
  id: string;
  orderId: string;
  driverId: string;
  vehicleId: string;
  round: number;
  rank: number;
  etaS: number;
  distanceM: number;
  score: number;
  status: OfferStatus;
  declineReason: string | null;
  fence: number;
  createdAt: Date;
  expiresAt: Date;
  respondedAt: Date | null;
};

function mapSession(r: {
  orderId: string;
  status: string;
  round: number;
  radiusM: number;
  excludedDriverIds: string[] | null;
  offersCount: number;
  strategy: string;
  fence: string | number;
  version: number;
  candidatesSnapshot: unknown;
  startedAt: Date;
  completedAt: Date | null;
  nextStepAt: Date | null;
}): DispatchSessionRow {
  return {
    orderId: r.orderId,
    status: r.status as DispatchSessionStatus,
    round: r.round,
    radiusM: r.radiusM,
    excludedDriverIds: r.excludedDriverIds ?? [],
    offersCount: r.offersCount,
    strategy: r.strategy as DispatchStrategy,
    fence: Number(r.fence),
    version: r.version,
    candidatesSnapshot: Array.isArray(r.candidatesSnapshot)
      ? (r.candidatesSnapshot as DispatchCandidateSnapshot[])
      : [],
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    nextStepAt: r.nextStepAt,
  };
}

function mapOffer(r: {
  id: string;
  orderId: string;
  driverId: string;
  vehicleId: string;
  round: number;
  rank: number;
  etaS: number;
  distanceM: number;
  score: string | number;
  status: string;
  declineReason: string | null;
  fence: string | number;
  createdAt: Date;
  expiresAt: Date;
  respondedAt: Date | null;
}): OfferRow {
  return {
    id: r.id,
    orderId: r.orderId,
    driverId: r.driverId,
    vehicleId: r.vehicleId,
    round: r.round,
    rank: r.rank,
    etaS: r.etaS,
    distanceM: r.distanceM,
    score: Number(r.score),
    status: r.status as OfferStatus,
    declineReason: r.declineReason,
    fence: Number(r.fence),
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    respondedAt: r.respondedAt,
  };
}

export function toOfferRowDto(row: OfferRow): DispatchOfferRowDto {
  return {
    id: row.id,
    orderId: row.orderId,
    driverId: row.driverId,
    vehicleId: row.vehicleId,
    round: row.round,
    rank: row.rank,
    etaS: row.etaS,
    distanceM: row.distanceM,
    score: row.score,
    status: row.status,
    declineReason: row.declineReason,
    fence: row.fence,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    respondedAt: row.respondedAt ? row.respondedAt.toISOString() : null,
  };
}

export async function ensureDispatchSession(
  sql: Sql,
  input: {
    orderId: string;
    initialRadiusM: number;
    strategy: DispatchStrategy;
    excludedDriverIds: string[];
    now: Date;
  },
): Promise<DispatchSessionRow> {
  const rows = await sql<Array<Parameters<typeof mapSession>[0]>>`
    insert into dispatch.dispatch_sessions (
      order_id, status, round, radius_m, excluded_driver_ids, strategy, started_at, next_step_at
    )
    values (
      ${input.orderId}::uuid,
      'active',
      1,
      ${input.initialRadiusM},
      ${input.excludedDriverIds}::uuid[],
      ${input.strategy},
      ${input.now},
      ${input.now}
    )
    on conflict (order_id) do update set
      status = case when dispatch.dispatch_sessions.status in ('failed', 'completed') then 'active' else dispatch.dispatch_sessions.status end,
      excluded_driver_ids = (
        select array(select distinct unnest(dispatch.dispatch_sessions.excluded_driver_ids || excluded.excluded_driver_ids))
      ),
      next_step_at = ${input.now},
      version = dispatch.dispatch_sessions.version + 1
    returning
      order_id as "orderId",
      status,
      round,
      radius_m as "radiusM",
      excluded_driver_ids as "excludedDriverIds",
      offers_count as "offersCount",
      strategy,
      fence::text as fence,
      version,
      candidates_snapshot as "candidatesSnapshot",
      started_at as "startedAt",
      completed_at as "completedAt",
      next_step_at as "nextStepAt"
  `;
  const row = rows[0];
  if (!row) throw new Error("Не удалось создать сессию диспетчеризации");
  return mapSession(row);
}

export async function findDispatchSession(sql: Sql, orderId: string): Promise<DispatchSessionRow | null> {
  const rows = await sql<Array<Parameters<typeof mapSession>[0]>>`
    select
      order_id as "orderId",
      status,
      round,
      radius_m as "radiusM",
      excluded_driver_ids as "excludedDriverIds",
      offers_count as "offersCount",
      strategy,
      fence::text as fence,
      version,
      candidates_snapshot as "candidatesSnapshot",
      started_at as "startedAt",
      completed_at as "completedAt",
      next_step_at as "nextStepAt"
    from dispatch.dispatch_sessions
    where order_id = ${orderId}::uuid
  `;
  return rows[0] ? mapSession(rows[0]) : null;
}

/**
 * Обновление сессии с проверкой fencing token (`AND fence <= $fence`).
 * Если старый «уснувший» воркер проснётся со старым токеном — получит 0 строк и будет отсечён.
 */
export async function updateSessionWithFence(
  sql: Sql,
  input: {
    orderId: string;
    fence: number;
    round: number;
    radiusM: number;
    offersDelta: number;
    candidatesSnapshot?: DispatchCandidateSnapshot[];
    nextStepAt: Date | null;
  },
): Promise<boolean> {
  const rows = await sql<Array<{ orderId: string }>>`
    update dispatch.dispatch_sessions
    set
      fence = ${input.fence},
      round = ${input.round},
      radius_m = ${input.radiusM},
      offers_count = offers_count + ${input.offersDelta},
      candidates_snapshot = coalesce(${input.candidatesSnapshot ? sql.json(input.candidatesSnapshot as never) : null}, candidates_snapshot),
      next_step_at = ${input.nextStepAt},
      version = version + 1
    where order_id = ${input.orderId}::uuid
      and status = 'active'
      and fence <= ${input.fence}
    returning order_id as "orderId"
  `;
  return rows.length > 0;
}

export async function addExcludedDriver(sql: Sql, orderId: string, driverId: string, nextStepAt: Date): Promise<void> {
  await sql`
    update dispatch.dispatch_sessions
    set
      excluded_driver_ids = (
        select array(select distinct unnest(excluded_driver_ids || array[${driverId}::uuid]))
      ),
      next_step_at = ${nextStepAt},
      version = version + 1
    where order_id = ${orderId}::uuid
  `;
}

export async function closeDispatchSession(
  sql: Sql,
  orderId: string,
  status: "completed" | "failed" | "cancelled",
  now: Date,
): Promise<void> {
  await sql`
    update dispatch.dispatch_sessions
    set status = ${status}, completed_at = coalesce(completed_at, ${now}), next_step_at = null, version = version + 1
    where order_id = ${orderId}::uuid
  `;
}

export async function insertOffer(
  sql: Sql,
  input: {
    id: string;
    orderId: string;
    driverId: string;
    vehicleId: string;
    round: number;
    rank: number;
    etaS: number;
    distanceM: number;
    score: number;
    fence: number;
    createdAt: Date;
    expiresAt: Date;
  },
): Promise<OfferRow> {
  const rows = await sql<Array<Parameters<typeof mapOffer>[0]>>`
    insert into dispatch.offers (
      id, order_id, driver_id, vehicle_id, round, rank, eta_s, distance_m, score,
      status, fence, created_at, expires_at
    )
    values (
      ${input.id}::uuid,
      ${input.orderId}::uuid,
      ${input.driverId}::uuid,
      ${input.vehicleId}::uuid,
      ${input.round},
      ${input.rank},
      ${input.etaS},
      ${input.distanceM},
      ${input.score},
      'pending',
      ${input.fence},
      ${input.createdAt},
      ${input.expiresAt}
    )
    returning
      id,
      order_id as "orderId",
      driver_id as "driverId",
      vehicle_id as "vehicleId",
      round,
      rank,
      eta_s as "etaS",
      distance_m as "distanceM",
      score::text as score,
      status,
      decline_reason as "declineReason",
      fence::text as fence,
      created_at as "createdAt",
      expires_at as "expiresAt",
      responded_at as "respondedAt"
  `;
  const row = rows[0];
  if (!row) throw new Error("Не удалось создать оффер");
  return mapOffer(row);
}

export async function findOfferById(sql: Sql, offerId: string): Promise<OfferRow | null> {
  const rows = await sql<Array<Parameters<typeof mapOffer>[0]>>`
    select
      id,
      order_id as "orderId",
      driver_id as "driverId",
      vehicle_id as "vehicleId",
      round,
      rank,
      eta_s as "etaS",
      distance_m as "distanceM",
      score::text as score,
      status,
      decline_reason as "declineReason",
      fence::text as fence,
      created_at as "createdAt",
      expires_at as "expiresAt",
      responded_at as "respondedAt"
    from dispatch.offers
    where id = ${offerId}::uuid
  `;
  return rows[0] ? mapOffer(rows[0]) : null;
}

export async function findPendingOfferForDriver(sql: Sql, driverId: string): Promise<OfferRow | null> {
  const rows = await sql<Array<Parameters<typeof mapOffer>[0]>>`
    select
      id,
      order_id as "orderId",
      driver_id as "driverId",
      vehicle_id as "vehicleId",
      round,
      rank,
      eta_s as "etaS",
      distance_m as "distanceM",
      score::text as score,
      status,
      decline_reason as "declineReason",
      fence::text as fence,
      created_at as "createdAt",
      expires_at as "expiresAt",
      responded_at as "respondedAt"
    from dispatch.offers
    where driver_id = ${driverId}::uuid and status = 'pending'
    order by created_at desc
    limit 1
  `;
  return rows[0] ? mapOffer(rows[0]) : null;
}

export async function listPendingOffersForOrder(sql: Sql, orderId: string): Promise<OfferRow[]> {
  const rows = await sql<Array<Parameters<typeof mapOffer>[0]>>`
    select
      id,
      order_id as "orderId",
      driver_id as "driverId",
      vehicle_id as "vehicleId",
      round,
      rank,
      eta_s as "etaS",
      distance_m as "distanceM",
      score::text as score,
      status,
      decline_reason as "declineReason",
      fence::text as fence,
      created_at as "createdAt",
      expires_at as "expiresAt",
      responded_at as "respondedAt"
    from dispatch.offers
    where order_id = ${orderId}::uuid and status = 'pending'
  `;
  return rows.map(mapOffer);
}

export async function listOffersForOrder(sql: Sql, orderId: string): Promise<OfferRow[]> {
  const rows = await sql<Array<Parameters<typeof mapOffer>[0]>>`
    select
      id,
      order_id as "orderId",
      driver_id as "driverId",
      vehicle_id as "vehicleId",
      round,
      rank,
      eta_s as "etaS",
      distance_m as "distanceM",
      score::text as score,
      status,
      decline_reason as "declineReason",
      fence::text as fence,
      created_at as "createdAt",
      expires_at as "expiresAt",
      responded_at as "respondedAt"
    from dispatch.offers
    where order_id = ${orderId}::uuid
    order by created_at asc
  `;
  return rows.map(mapOffer);
}

/**
 * Условный перевод `pending → accepted` с проверкой дедлайна по часам (`$now <= expires_at + 2s`).
 */
export async function markOfferAcceptedIfPending(
  sql: Sql,
  input: { offerId: string; driverId: string; now: Date; graceMs: number },
): Promise<OfferRow | null> {
  const cutoff = new Date(input.now.getTime() - input.graceMs);
  const rows = await sql<Array<Parameters<typeof mapOffer>[0]>>`
    update dispatch.offers
    set status = 'accepted', responded_at = ${input.now}
    where id = ${input.offerId}::uuid
      and driver_id = ${input.driverId}::uuid
      and status = 'pending'
      and expires_at >= ${cutoff}
    returning
      id,
      order_id as "orderId",
      driver_id as "driverId",
      vehicle_id as "vehicleId",
      round,
      rank,
      eta_s as "etaS",
      distance_m as "distanceM",
      score::text as score,
      status,
      decline_reason as "declineReason",
      fence::text as fence,
      created_at as "createdAt",
      expires_at as "expiresAt",
      responded_at as "respondedAt"
  `;
  return rows[0] ? mapOffer(rows[0]) : null;
}

export async function transitionPendingOffer(
  sql: Sql,
  input: {
    offerId: string;
    nextStatus: "declined" | "expired" | "cancelled" | "failed";
    declineReason?: string | null;
    now: Date;
  },
): Promise<OfferRow | null> {
  const rows = await sql<Array<Parameters<typeof mapOffer>[0]>>`
    update dispatch.offers
    set
      status = ${input.nextStatus},
      decline_reason = coalesce(${input.declineReason ?? null}, decline_reason),
      responded_at = ${input.now}
    where id = ${input.offerId}::uuid
      and status = 'pending'
    returning
      id,
      order_id as "orderId",
      driver_id as "driverId",
      vehicle_id as "vehicleId",
      round,
      rank,
      eta_s as "etaS",
      distance_m as "distanceM",
      score::text as score,
      status,
      decline_reason as "declineReason",
      fence::text as fence,
      created_at as "createdAt",
      expires_at as "expiresAt",
      responded_at as "respondedAt"
  `;
  return rows[0] ? mapOffer(rows[0]) : null;
}

export async function cancelOtherPendingOffersForOrder(
  sql: Sql,
  orderId: string,
  exceptOfferId: string | null,
  now: Date,
): Promise<OfferRow[]> {
  const rows = exceptOfferId
    ? await sql<Array<Parameters<typeof mapOffer>[0]>>`
        update dispatch.offers
        set status = 'cancelled', responded_at = ${now}
        where order_id = ${orderId}::uuid and status = 'pending' and id <> ${exceptOfferId}::uuid
        returning
          id, order_id as "orderId", driver_id as "driverId", vehicle_id as "vehicleId",
          round, rank, eta_s as "etaS", distance_m as "distanceM", score::text as score,
          status, decline_reason as "declineReason", fence::text as fence,
          created_at as "createdAt", expires_at as "expiresAt", responded_at as "respondedAt"
      `
    : await sql<Array<Parameters<typeof mapOffer>[0]>>`
        update dispatch.offers
        set status = 'cancelled', responded_at = ${now}
        where order_id = ${orderId}::uuid and status = 'pending'
        returning
          id, order_id as "orderId", driver_id as "driverId", vehicle_id as "vehicleId",
          round, rank, eta_s as "etaS", distance_m as "distanceM", score::text as score,
          status, decline_reason as "declineReason", fence::text as fence,
          created_at as "createdAt", expires_at as "expiresAt", responded_at as "respondedAt"
      `;
  return rows.map(mapOffer);
}

export async function findExpiredPendingOffers(sql: Sql, cutoff: Date, limit = 50): Promise<OfferRow[]> {
  const rows = await sql<Array<Parameters<typeof mapOffer>[0]>>`
    select
      id, order_id as "orderId", driver_id as "driverId", vehicle_id as "vehicleId",
      round, rank, eta_s as "etaS", distance_m as "distanceM", score::text as score,
      status, decline_reason as "declineReason", fence::text as fence,
      created_at as "createdAt", expires_at as "expiresAt", responded_at as "respondedAt"
    from dispatch.offers
    where status = 'pending' and expires_at < ${cutoff}
    order by expires_at asc
    limit ${limit}
  `;
  return rows.map(mapOffer);
}

export async function findStalledActiveSessions(sql: Sql, now: Date, limit = 50): Promise<DispatchSessionRow[]> {
  const rows = await sql<Array<Parameters<typeof mapSession>[0]>>`
    select
      s.order_id as "orderId",
      s.status,
      s.round,
      s.radius_m as "radiusM",
      s.excluded_driver_ids as "excludedDriverIds",
      s.offers_count as "offersCount",
      s.strategy,
      s.fence::text as fence,
      s.version,
      s.candidates_snapshot as "candidatesSnapshot",
      s.started_at as "startedAt",
      s.completed_at as "completedAt",
      s.next_step_at as "nextStepAt"
    from dispatch.dispatch_sessions s
    join orders.orders o on o.id = s.order_id
    where s.status = 'active'
      and o.status = 'searching'
      and (s.next_step_at is null or s.next_step_at <= ${now})
      and not exists (
        select 1 from dispatch.offers f
        where f.order_id = s.order_id and f.status = 'pending'
      )
    limit ${limit}
  `;
  return rows.map(mapSession);
}

export async function computeDriverAcceptanceRate(sql: Sql, driverId: string): Promise<number | null> {
  const rows = await sql<Array<{ total: string; accepted: string }>>`
    select
      count(*)::text as total,
      count(*) filter (where status = 'accepted')::text as accepted
    from dispatch.offers
    where driver_id = ${driverId}::uuid
      and status in ('accepted', 'declined', 'expired')
  `;
  const total = Number(rows[0]?.total ?? 0);
  if (total === 0) return null;
  return Math.round((Number(rows[0]?.accepted ?? 0) / total) * 1000) / 1000;
}

export async function queryDispatchMetrics(
  sql: Sql,
  since: Date,
): Promise<{
  totalSessions: number;
  assignedCount: number;
  noDriversCount: number;
  assignP50S: number | null;
  assignP95S: number | null;
  offersPerOrder: number;
  acceptanceRate: number | null;
  noDriversRate: number;
  avgEtaS: number | null;
  avgRadiusM: number | null;
}> {
  const [sessRow] = await sql<
    Array<{
      total: string;
      assigned: string;
      failed: string;
      p50: string | null;
      p95: string | null;
      avgOffers: string | null;
      avgRadius: string | null;
    }>
  >`
    select
      count(*)::text as total,
      count(*) filter (where status = 'completed')::text as assigned,
      count(*) filter (where status = 'failed')::text as failed,
      percentile_cont(0.5) within group (
        order by extract(epoch from (completed_at - started_at))
      ) filter (where status = 'completed' and completed_at is not null)::text as p50,
      percentile_cont(0.95) within group (
        order by extract(epoch from (completed_at - started_at))
      ) filter (where status = 'completed' and completed_at is not null)::text as p95,
      avg(offers_count)::text as "avgOffers",
      avg(radius_m) filter (where status = 'completed')::text as "avgRadius"
    from dispatch.dispatch_sessions
    where started_at >= ${since}
  `;

  const [offerRow] = await sql<
    Array<{
      decided: string;
      accepted: string;
      avgEta: string | null;
    }>
  >`
    select
      count(*) filter (where status in ('accepted', 'declined', 'expired'))::text as decided,
      count(*) filter (where status = 'accepted')::text as accepted,
      avg(eta_s) filter (where status = 'accepted')::text as "avgEta"
    from dispatch.offers
    where created_at >= ${since}
  `;

  const totalSessions = Number(sessRow?.total ?? 0);
  const assignedCount = Number(sessRow?.assigned ?? 0);
  const noDriversCount = Number(sessRow?.failed ?? 0);
  const decided = Number(offerRow?.decided ?? 0);
  const accepted = Number(offerRow?.accepted ?? 0);

  return {
    totalSessions,
    assignedCount,
    noDriversCount,
    assignP50S: sessRow?.p50 !== null && sessRow?.p50 !== undefined ? Math.round(Number(sessRow.p50) * 10) / 10 : null,
    assignP95S: sessRow?.p95 !== null && sessRow?.p95 !== undefined ? Math.round(Number(sessRow.p95) * 10) / 10 : null,
    offersPerOrder: sessRow?.avgOffers ? Math.round(Number(sessRow.avgOffers) * 100) / 100 : 0,
    acceptanceRate: decided > 0 ? Math.round((accepted / decided) * 1000) / 1000 : null,
    noDriversRate: totalSessions > 0 ? Math.round((noDriversCount / totalSessions) * 1000) / 1000 : 0,
    avgEtaS: offerRow?.avgEta ? Math.round(Number(offerRow.avgEta)) : null,
    avgRadiusM: sessRow?.avgRadius ? Math.round(Number(sessRow.avgRadius)) : null,
  };
}

/**
 * Проверка всех ключевых SQL-инвариантов Фазы 8 (§8.1-J).
 */
export async function checkSqlInvariants(sql: Sql, now: Date): Promise<string[]> {
  const violations: string[] = [];

  const dupDriverOrders = await sql<Array<{ driverId: string; cnt: string }>>`
    select driver_id as "driverId", count(*)::text as cnt
    from orders.orders
    where driver_id is not null and status in ('driver_assigned', 'driver_arrived', 'in_progress')
    group by driver_id
    having count(*) > 1
  `;
  for (const r of dupDriverOrders) {
    violations.push(`Водитель ${r.driverId} имеет ${r.cnt} активных заказов`);
  }

  const dupAccepted = await sql<Array<{ orderId: string; cnt: string }>>`
    select order_id as "orderId", count(*)::text as cnt
    from dispatch.offers
    where status = 'accepted'
    group by order_id
    having count(*) > 1
  `;
  for (const r of dupAccepted) {
    violations.push(`Заказ ${r.orderId} имеет ${r.cnt} принятых офферов`);
  }

  const dupPendingDriver = await sql<Array<{ driverId: string; cnt: string }>>`
    select driver_id as "driverId", count(*)::text as cnt
    from dispatch.offers
    where status = 'pending'
    group by driver_id
    having count(*) > 1
  `;
  for (const r of dupPendingDriver) {
    violations.push(`Водитель ${r.driverId} имеет ${r.cnt} активных pending-офферов`);
  }

  const mismatchAccepted = await sql<Array<{ orderId: string }>>`
    select o.id as "orderId"
    from orders.orders o
    join dispatch.dispatch_sessions s on s.order_id = o.id
    where o.status in ('driver_assigned', 'driver_arrived', 'in_progress', 'completed')
      and o.driver_id is not null
      and exists (select 1 from dispatch.offers f where f.order_id = o.id)
      and not exists (
        select 1 from dispatch.offers f
        where f.order_id = o.id and f.status = 'accepted' and f.driver_id = o.driver_id
      )
  `;
  for (const r of mismatchAccepted) {
    violations.push(`Назначенный заказ ${r.orderId} не имеет ровно одного accepted-оффера назначенного водителя`);
  }

  const staleCutoff = new Date(now.getTime() - 10_000);
  const stalePending = await sql<Array<{ id: string }>>`
    select id from dispatch.offers
    where status = 'pending' and expires_at < ${staleCutoff}
  `;
  for (const r of stalePending) {
    violations.push(`Зависший pending-оффер ${r.id} старше дедлайна + 10 с`);
  }

  return violations;
}
