import type {
  RouteStepItem,
  TripChatMessageDto,
  TripFinalizeStatus,
  TripRouteDto,
  TripRouteLeg,
  TripRouteReason,
} from "@taxi/contracts";
import type { Sql } from "../../platform/db";

export type OrderTripMetaRow = {
  orderId: string;
  passengerId: string;
  driverId: string | null;
  status: string;
  activeRouteVersion: number;
  activeRouteLeg: TripRouteLeg | null;
  startPin: string | null;
  pinEnabled: boolean;
  waitingPaidS: number | null;
  approachingNotifiedAt: Date | null;
  rerouteCount: number;
  arrivedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  arrivedDistanceM: number | null;
  completedDistanceM: number | null;
  completedFarFromDropoff: boolean;
  completeReason: string | null;
  actualDistanceM: number | null;
  actualDurationS: number | null;
  matchedPolyline6: string | null;
  matchConfidence: number | null;
  gapBridgedM: number | null;
  finalizeStatus: TripFinalizeStatus | null;
  pickupLat: number;
  pickupLon: number;
  dropoffLat: number;
  dropoffLon: number;
  routeDistanceM: number;
  routeDurationS: number;
  routePolyline6: string;
};

export type ShareLinkRow = {
  id: string;
  orderId: string;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  views: number;
};

export async function getOrderTripMeta(sql: Sql, orderId: string): Promise<OrderTripMetaRow | null> {
  const rows = await sql<Array<OrderTripMetaRow>>`
    select
      id as "orderId",
      passenger_id as "passengerId",
      driver_id as "driverId",
      status,
      active_route_version as "activeRouteVersion",
      active_route_leg as "activeRouteLeg",
      start_pin as "startPin",
      pin_enabled as "pinEnabled",
      waiting_paid_s as "waitingPaidS",
      approaching_notified_at as "approachingNotifiedAt",
      reroute_count as "rerouteCount",
      arrived_at as "arrivedAt",
      started_at as "startedAt",
      completed_at as "completedAt",
      arrived_distance_m as "arrivedDistanceM",
      completed_distance_m as "completedDistanceM",
      completed_far_from_dropoff as "completedFarFromDropoff",
      complete_reason as "completeReason",
      actual_distance_m as "actualDistanceM",
      actual_duration_s as "actualDurationS",
      matched_polyline6 as "matchedPolyline6",
      match_confidence as "matchConfidence",
      gap_bridged_m as "gapBridgedM",
      finalize_status as "finalizeStatus",
      st_y(pickup_snapped::geometry) as "pickupLat",
      st_x(pickup_snapped::geometry) as "pickupLon",
      st_y(dropoff_snapped::geometry) as "dropoffLat",
      st_x(dropoff_snapped::geometry) as "dropoffLon",
      route_distance_m as "routeDistanceM",
      route_duration_s as "routeDurationS",
      route_polyline6 as "routePolyline6"
    from orders.orders
    where id = ${orderId}::uuid
  `;
  return rows[0] ?? null;
}

export async function insertOrderRoute(
  sql: Sql,
  input: {
    id: string;
    orderId: string;
    version: number;
    leg: TripRouteLeg;
    reason: TripRouteReason;
    originLat: number;
    originLon: number;
    polyline6: string;
    distanceM: number;
    durationS: number;
    steps: RouteStepItem[];
    now: Date;
  },
): Promise<TripRouteDto> {
  await sql`
    insert into orders.order_routes (
      id, order_id, version, leg, reason, origin_lat, origin_lon,
      polyline6, distance_m, duration_s, steps, created_at
    )
    values (
      ${input.id}::uuid,
      ${input.orderId}::uuid,
      ${input.version},
      ${input.leg},
      ${input.reason},
      ${input.originLat},
      ${input.originLon},
      ${input.polyline6},
      ${input.distanceM},
      ${input.durationS},
      ${sql.json(input.steps as never)},
      ${input.now}
    )
  `;

  await sql`
    update orders.orders
    set
      active_route_version = ${input.version},
      active_route_leg = ${input.leg},
      reroute_count = reroute_count + ${input.reason === "reroute" ? 1 : 0}
    where id = ${input.orderId}::uuid
  `;

  return {
    version: input.version,
    leg: input.leg,
    reason: input.reason,
    polyline6: input.polyline6,
    distanceM: input.distanceM,
    durationS: input.durationS,
    steps: input.steps,
    createdAt: input.now.toISOString(),
  };
}

export async function getLatestOrderRoute(sql: Sql, orderId: string): Promise<TripRouteDto | null> {
  const rows = await sql<
    Array<{
      version: number;
      leg: string;
      reason: string;
      polyline6: string;
      distanceM: number;
      durationS: number;
      steps: unknown;
      createdAt: Date;
    }>
  >`
    select
      version, leg, reason, polyline6, distance_m as "distanceM",
      duration_s as "durationS", steps, created_at as "createdAt"
    from orders.order_routes
    where order_id = ${orderId}::uuid
    order by version desc
    limit 1
  `;
  const r = rows[0];
  if (!r) return null;
  return {
    version: r.version,
    leg: r.leg as TripRouteLeg,
    reason: r.reason as TripRouteReason,
    polyline6: r.polyline6,
    distanceM: r.distanceM,
    durationS: r.durationS,
    steps: Array.isArray(r.steps) ? (r.steps as RouteStepItem[]) : [],
    createdAt: r.createdAt.toISOString(),
  };
}

export async function listOrderRoutes(sql: Sql, orderId: string): Promise<TripRouteDto[]> {
  const rows = await sql<
    Array<{
      version: number;
      leg: string;
      reason: string;
      polyline6: string;
      distanceM: number;
      durationS: number;
      steps: unknown;
      createdAt: Date;
    }>
  >`
    select
      version, leg, reason, polyline6, distance_m as "distanceM",
      duration_s as "durationS", steps, created_at as "createdAt"
    from orders.order_routes
    where order_id = ${orderId}::uuid
    order by version asc
  `;
  return rows.map((r) => ({
    version: r.version,
    leg: r.leg as TripRouteLeg,
    reason: r.reason as TripRouteReason,
    polyline6: r.polyline6,
    distanceM: r.distanceM,
    durationS: r.durationS,
    steps: Array.isArray(r.steps) ? (r.steps as RouteStepItem[]) : [],
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function setOrderPin(sql: Sql, orderId: string, pin: string, pinEnabled: boolean): Promise<void> {
  await sql`
    update orders.orders
    set start_pin = ${pin}, pin_enabled = ${pinEnabled}
    where id = ${orderId}::uuid
  `;
}

export async function setWaitingPaidS(sql: Sql, orderId: string, waitingPaidS: number): Promise<void> {
  await sql`
    update orders.orders
    set waiting_paid_s = ${Math.max(0, Math.round(waitingPaidS))}
    where id = ${orderId}::uuid
  `;
}

export async function markApproachingNotified(sql: Sql, orderId: string, now: Date): Promise<boolean> {
  const rows = await sql<Array<{ id: string }>>`
    update orders.orders
    set approaching_notified_at = ${now}
    where id = ${orderId}::uuid and approaching_notified_at is null
    returning id
  `;
  return rows.length > 0;
}

export async function setArrivedDistance(sql: Sql, orderId: string, distanceM: number): Promise<void> {
  await sql`
    update orders.orders set arrived_distance_m = ${Math.round(distanceM)} where id = ${orderId}::uuid
  `;
}

export async function setCompletionMetadata(
  sql: Sql,
  input: { orderId: string; distanceM: number | null; farFromDropoff: boolean; reason: string | null },
): Promise<void> {
  await sql`
    update orders.orders
    set
      completed_distance_m = ${input.distanceM !== null ? Math.round(input.distanceM) : null},
      completed_far_from_dropoff = ${input.farFromDropoff},
      complete_reason = ${input.reason},
      finalize_status = 'pending'
    where id = ${input.orderId}::uuid
  `;
}

export async function saveTripFinalization(
  sql: Sql,
  input: {
    orderId: string;
    actualDistanceM: number;
    actualDurationS: number;
    matchedPolyline6: string | null;
    matchConfidence: number | null;
    gapBridgedM: number;
    status: TripFinalizeStatus;
  },
): Promise<void> {
  await sql`
    update orders.orders
    set
      actual_distance_m = ${Math.max(0, Math.round(input.actualDistanceM))},
      actual_duration_s = ${Math.max(0, Math.round(input.actualDurationS))},
      matched_polyline6 = ${input.matchedPolyline6},
      match_confidence = ${input.matchConfidence},
      gap_bridged_m = ${Math.max(0, Math.round(input.gapBridgedM))},
      finalize_status = ${input.status}
    where id = ${input.orderId}::uuid
  `;
}

export async function insertChatMessageIdempotent(
  sql: Sql,
  input: {
    id: string;
    orderId: string;
    senderId: string;
    senderRole: "passenger" | "driver" | "system";
    text: string;
    now: Date;
  },
): Promise<{ message: TripChatMessageDto; created: boolean }> {
  const inserted = await sql<
    Array<{
      id: string;
      orderId: string;
      senderId: string;
      senderRole: string;
      text: string;
      createdAt: Date;
      deliveredAt: Date | null;
      readAt: Date | null;
    }>
  >`
    insert into orders.chat_messages (id, order_id, sender_id, sender_role, text, created_at)
    values (${input.id}::uuid, ${input.orderId}::uuid, ${input.senderId}::uuid, ${input.senderRole}, ${input.text}, ${input.now})
    on conflict (id) do nothing
    returning
      id, order_id as "orderId", sender_id as "senderId", sender_role as "senderRole",
      text, created_at as "createdAt", delivered_at as "deliveredAt", read_at as "readAt"
  `;

  if (inserted[0]) {
    const r = inserted[0];
    return {
      created: true,
      message: {
        id: r.id,
        orderId: r.orderId,
        senderId: r.senderId,
        senderRole: r.senderRole as TripChatMessageDto["senderRole"],
        text: r.text,
        createdAt: r.createdAt.toISOString(),
        deliveredAt: r.deliveredAt ? r.deliveredAt.toISOString() : null,
        readAt: r.readAt ? r.readAt.toISOString() : null,
      },
    };
  }

  const existing = await sql<
    Array<{
      id: string;
      orderId: string;
      senderId: string;
      senderRole: string;
      text: string;
      createdAt: Date;
      deliveredAt: Date | null;
      readAt: Date | null;
    }>
  >`
    select
      id, order_id as "orderId", sender_id as "senderId", sender_role as "senderRole",
      text, created_at as "createdAt", delivered_at as "deliveredAt", read_at as "readAt"
    from orders.chat_messages
    where id = ${input.id}::uuid
  `;
  const r = existing[0];
  if (!r) throw new Error("Не удалось сохранить сообщение чата");
  return {
    created: false,
    message: {
      id: r.id,
      orderId: r.orderId,
      senderId: r.senderId,
      senderRole: r.senderRole as TripChatMessageDto["senderRole"],
      text: r.text,
      createdAt: r.createdAt.toISOString(),
      deliveredAt: r.deliveredAt ? r.deliveredAt.toISOString() : null,
      readAt: r.readAt ? r.readAt.toISOString() : null,
    },
  };
}

export async function listChatMessages(sql: Sql, orderId: string, afterId?: string): Promise<TripChatMessageDto[]> {
  const rows = afterId
    ? await sql<
        Array<{
          id: string;
          orderId: string;
          senderId: string;
          senderRole: string;
          text: string;
          createdAt: Date;
          deliveredAt: Date | null;
          readAt: Date | null;
        }>
      >`
        select
          id, order_id as "orderId", sender_id as "senderId", sender_role as "senderRole",
          text, created_at as "createdAt", delivered_at as "deliveredAt", read_at as "readAt"
        from orders.chat_messages
        where order_id = ${orderId}::uuid
          and created_at > coalesce((select created_at from orders.chat_messages where id = ${afterId}::uuid), to_timestamp(0))
        order by created_at asc, id asc
        limit 200
      `
    : await sql<
        Array<{
          id: string;
          orderId: string;
          senderId: string;
          senderRole: string;
          text: string;
          createdAt: Date;
          deliveredAt: Date | null;
          readAt: Date | null;
        }>
      >`
        select
          id, order_id as "orderId", sender_id as "senderId", sender_role as "senderRole",
          text, created_at as "createdAt", delivered_at as "deliveredAt", read_at as "readAt"
        from orders.chat_messages
        where order_id = ${orderId}::uuid
        order by created_at asc, id asc
        limit 200
      `;

  return rows.map((r) => ({
    id: r.id,
    orderId: r.orderId,
    senderId: r.senderId,
    senderRole: r.senderRole as TripChatMessageDto["senderRole"],
    text: r.text,
    createdAt: r.createdAt.toISOString(),
    deliveredAt: r.deliveredAt ? r.deliveredAt.toISOString() : null,
    readAt: r.readAt ? r.readAt.toISOString() : null,
  }));
}

export async function markChatMessagesRead(
  sql: Sql,
  input: { orderId: string; readerId: string; upToId: string; now: Date },
): Promise<string[]> {
  const rows = await sql<Array<{ id: string }>>`
    update orders.chat_messages
    set
      delivered_at = coalesce(delivered_at, ${input.now}),
      read_at = coalesce(read_at, ${input.now})
    where order_id = ${input.orderId}::uuid
      and sender_id <> ${input.readerId}::uuid
      and read_at is null
      and created_at <= coalesce((select created_at from orders.chat_messages where id = ${input.upToId}::uuid), ${input.now})
    returning id
  `;
  return rows.map((r) => r.id);
}

export async function countUnreadChat(sql: Sql, orderId: string, viewerId: string): Promise<number> {
  const rows = await sql<Array<{ cnt: string }>>`
    select count(*)::text as cnt
    from orders.chat_messages
    where order_id = ${orderId}::uuid
      and sender_id <> ${viewerId}::uuid
      and read_at is null
  `;
  return Number(rows[0]?.cnt ?? 0);
}

export async function insertShareLink(
  sql: Sql,
  input: { id: string; orderId: string; tokenHash: Buffer; createdBy: string; now: Date; expiresAt: Date },
): Promise<void> {
  await sql`
    insert into orders.share_links (id, order_id, token_hash, created_by, created_at, expires_at)
    values (${input.id}::uuid, ${input.orderId}::uuid, ${input.tokenHash}, ${input.createdBy}::uuid, ${input.now}, ${input.expiresAt})
  `;
}

export async function revokeShareLinksForOrder(sql: Sql, orderId: string, now: Date): Promise<number> {
  const rows = await sql<Array<{ id: string }>>`
    update orders.share_links
    set revoked_at = ${now}
    where order_id = ${orderId}::uuid and revoked_at is null
    returning id
  `;
  return rows.length;
}

export async function findActiveShareLinkByHash(sql: Sql, tokenHash: Buffer, now: Date): Promise<ShareLinkRow | null> {
  const rows = await sql<Array<ShareLinkRow>>`
    select
      id, order_id as "orderId", created_by as "createdBy",
      created_at as "createdAt", expires_at as "expiresAt",
      revoked_at as "revokedAt", views
    from orders.share_links
    where token_hash = ${tokenHash}
      and revoked_at is null
      and expires_at > ${now}
    limit 1
  `;
  return rows[0] ?? null;
}

export async function incrementShareViews(sql: Sql, shareId: string): Promise<void> {
  await sql`update orders.share_links set views = views + 1 where id = ${shareId}::uuid`;
}

export async function loadTripLocationPoints(
  sql: Sql,
  input: { orderId: string; driverId: string; from: Date; to: Date },
): Promise<Array<{ lat: number; lon: number; recordedAt: Date; accuracyM: number }>> {
  const rows = await sql<Array<{ lat: number; lon: number; recordedAt: Date; accuracyM: number }>>`
    select
      st_y(coalesce(filtered_location, location)::geometry) as lat,
      st_x(coalesce(filtered_location, location)::geometry) as lon,
      recorded_at as "recordedAt",
      accuracy_m as "accuracyM"
    from tracking.location_points
    where driver_id = ${input.driverId}::uuid
      and (
        order_id = ${input.orderId}::uuid
        or (recorded_at >= ${input.from} and recorded_at <= ${input.to})
      )
      and (flags & 1) = 0
    order by recorded_at asc
    limit 2000
  `;
  return rows;
}
