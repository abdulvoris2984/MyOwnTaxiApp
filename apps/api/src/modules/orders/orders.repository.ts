import type {
  DriverSnapshot,
  FareBreakdown,
  OrderActorType,
  OrderDto,
  OrderEventItem,
  OrderStatus,
  PaymentMethod,
  VehicleSnapshot,
} from "@taxi/contracts";
import type { Sql } from "../../platform/db";
import type { OrderStateSnapshot } from "./order-machine";

export type OrderRow = {
  id: string;
  passengerId: string;
  driverId: string | null;
  vehicleId: string | null;
  serviceAreaId: string;
  vehicleClass: string;
  status: OrderStatus;
  version: number;
  quoteId: string;
  tariffId: string;
  priceMinor: string;
  currency: string;
  priceBreakdown: FareBreakdown;
  surgeMultiplier: string;
  pickupLon: number;
  pickupLat: number;
  pickupTitle: string | null;
  pickupSubtitle: string | null;
  pickupEntrance: string | null;
  pickupComment: string | null;
  dropoffLon: number;
  dropoffLat: number;
  dropoffTitle: string | null;
  dropoffSubtitle: string | null;
  routeDistanceM: number;
  routeDurationS: number;
  routePolyline6: string;
  driverSnapshot: DriverSnapshot | null;
  vehicleSnapshot: VehicleSnapshot | null;
  paymentMethod: PaymentMethod;
  createdAt: Date;
  assignedAt: Date | null;
  arrivedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  cancelledBy: OrderActorType | null;
  cancelReason: string | null;
  cancelFeeApplicable: boolean;
  searchDeadlineAt: Date;
  excludedDriverIds: string[];
};

const ORDER_SELECT = (sql: Sql) => sql`
  id,
  passenger_id as "passengerId",
  driver_id as "driverId",
  vehicle_id as "vehicleId",
  service_area_id as "serviceAreaId",
  vehicle_class as "vehicleClass",
  status,
  version,
  quote_id as "quoteId",
  tariff_id as "tariffId",
  price_minor::text as "priceMinor",
  trim(currency) as currency,
  price_breakdown as "priceBreakdown",
  surge_multiplier::text as "surgeMultiplier",
  ST_X(pickup::geometry) as "pickupLon",
  ST_Y(pickup::geometry) as "pickupLat",
  pickup_title as "pickupTitle",
  pickup_subtitle as "pickupSubtitle",
  pickup_entrance as "pickupEntrance",
  pickup_comment as "pickupComment",
  ST_X(dropoff::geometry) as "dropoffLon",
  ST_Y(dropoff::geometry) as "dropoffLat",
  dropoff_title as "dropoffTitle",
  dropoff_subtitle as "dropoffSubtitle",
  route_distance_m as "routeDistanceM",
  route_duration_s as "routeDurationS",
  route_polyline6 as "routePolyline6",
  driver_snapshot as "driverSnapshot",
  vehicle_snapshot as "vehicleSnapshot",
  payment_method as "paymentMethod",
  created_at as "createdAt",
  assigned_at as "assignedAt",
  arrived_at as "arrivedAt",
  started_at as "startedAt",
  completed_at as "completedAt",
  cancelled_at as "cancelledAt",
  cancelled_by as "cancelledBy",
  cancel_reason as "cancelReason",
  cancel_fee_applicable as "cancelFeeApplicable",
  search_deadline_at as "searchDeadlineAt",
  excluded_driver_ids as "excludedDriverIds"
`;

export function toOrderDto(r: OrderRow): OrderDto {
  return {
    id: r.id,
    passengerId: r.passengerId,
    driverId: r.driverId,
    vehicleId: r.vehicleId,
    serviceAreaId: r.serviceAreaId,
    vehicleClass: r.vehicleClass,
    status: r.status,
    version: r.version,
    quoteId: r.quoteId,
    tariffId: r.tariffId,
    priceMinor: Number(r.priceMinor),
    currency: r.currency,
    priceBreakdown: r.priceBreakdown,
    surgeMultiplier: Number(r.surgeMultiplier),
    pickup: {
      lat: r.pickupLat,
      lon: r.pickupLon,
      title: r.pickupTitle,
      subtitle: r.pickupSubtitle,
      entrance: r.pickupEntrance,
      comment: r.pickupComment,
    },
    dropoff: {
      lat: r.dropoffLat,
      lon: r.dropoffLon,
      title: r.dropoffTitle,
      subtitle: r.dropoffSubtitle,
    },
    route: {
      distanceM: r.routeDistanceM,
      durationS: r.routeDurationS,
      polyline6: r.routePolyline6,
    },
    driver: r.driverSnapshot,
    vehicle: r.vehicleSnapshot,
    paymentMethod: r.paymentMethod,
    createdAt: r.createdAt.toISOString(),
    assignedAt: r.assignedAt ? r.assignedAt.toISOString() : null,
    arrivedAt: r.arrivedAt ? r.arrivedAt.toISOString() : null,
    startedAt: r.startedAt ? r.startedAt.toISOString() : null,
    completedAt: r.completedAt ? r.completedAt.toISOString() : null,
    cancelledAt: r.cancelledAt ? r.cancelledAt.toISOString() : null,
    cancelledBy: r.cancelledBy,
    cancelReason: r.cancelReason,
    cancelFeeApplicable: r.cancelFeeApplicable,
    searchDeadlineAt: r.searchDeadlineAt.toISOString(),
  };
}

export function toStateSnapshot(r: OrderRow): OrderStateSnapshot {
  return {
    id: r.id,
    status: r.status,
    version: r.version,
    passengerId: r.passengerId,
    driverId: r.driverId,
    vehicleId: r.vehicleId,
    pickup: { lat: r.pickupLat, lon: r.pickupLon },
    assignedAt: r.assignedAt,
    arrivedAt: r.arrivedAt,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    cancelledAt: r.cancelledAt,
    cancelledBy: r.cancelledBy,
    cancelReason: r.cancelReason,
    cancelFeeApplicable: r.cancelFeeApplicable,
    excludedDriverIds: r.excludedDriverIds ?? [],
  };
}

export async function findOrderById(sql: Sql, id: string): Promise<OrderRow | null> {
  const [row] = await sql<OrderRow[]>`
    select ${ORDER_SELECT(sql)}
    from orders.orders
    where id = ${id}::uuid
    limit 1
  `;
  return row ?? null;
}

export async function findActiveOrderForPassenger(sql: Sql, passengerId: string): Promise<OrderRow | null> {
  const [row] = await sql<OrderRow[]>`
    select ${ORDER_SELECT(sql)}
    from orders.orders
    where passenger_id = ${passengerId}::uuid
      and status in ('searching', 'driver_assigned', 'driver_arrived', 'in_progress')
    limit 1
  `;
  return row ?? null;
}

export async function findActiveOrderForDriver(sql: Sql, driverId: string): Promise<OrderRow | null> {
  const [row] = await sql<OrderRow[]>`
    select ${ORDER_SELECT(sql)}
    from orders.orders
    where driver_id = ${driverId}::uuid
      and status in ('driver_assigned', 'driver_arrived', 'in_progress')
    limit 1
  `;
  return row ?? null;
}

export async function insertOrderEvent(
  tx: Sql,
  input: {
    orderId: string;
    version: number;
    type: string;
    fromStatus: OrderStatus | null;
    toStatus: OrderStatus;
    actorType: OrderActorType;
    actorId: string | null;
    payload: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  await tx`
    insert into orders.order_events (
      order_id, version, type, from_status, to_status, actor_type, actor_id, payload, created_at
    )
    values (
      ${input.orderId}::uuid,
      ${input.version},
      ${input.type},
      ${input.fromStatus},
      ${input.toStatus},
      ${input.actorType},
      ${input.actorId ? tx`${input.actorId}::uuid` : tx`null`},
      ${tx.json(input.payload as never)},
      ${input.now}
    )
  `;
}

export async function listOrderEvents(sql: Sql, orderId: string): Promise<OrderEventItem[]> {
  const rows = await sql<
    Array<{
      id: string;
      orderId: string;
      version: number;
      type: string;
      fromStatus: OrderStatus | null;
      toStatus: OrderStatus;
      actorType: OrderActorType;
      actorId: string | null;
      payload: Record<string, unknown>;
      createdAt: Date;
    }>
  >`
    select
      id::text as id,
      order_id as "orderId",
      version,
      type,
      from_status as "fromStatus",
      to_status as "toStatus",
      actor_type as "actorType",
      actor_id as "actorId",
      payload,
      created_at as "createdAt"
    from orders.order_events
    where order_id = ${orderId}::uuid
    order by version asc
  `;

  return rows.map((r) => ({
    id: Number(r.id),
    orderId: r.orderId,
    version: r.version,
    type: r.type,
    fromStatus: r.fromStatus,
    toStatus: r.toStatus,
    actorType: r.actorType,
    actorId: r.actorId,
    payload: r.payload ?? {},
    createdAt: r.createdAt.toISOString(),
  }));
}

export function encodeOrderCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, "utf8").toString("base64url");
}

export function decodeOrderCursor(raw: string | undefined): { createdAt: Date; id: string } | null {
  if (!raw) return null;
  try {
    const [ts, id] = Buffer.from(raw, "base64url").toString("utf8").split("|");
    if (!ts || !id) return null;
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return null;
    return { createdAt: d, id };
  } catch {
    return null;
  }
}

export async function listOrdersPage(
  sql: Sql,
  input: {
    passengerId?: string;
    driverId?: string;
    status?: OrderStatus;
    cursor: { createdAt: Date; id: string } | null;
    limit: number;
  },
): Promise<{ items: OrderDto[]; nextCursor: string | null }> {
  const rows = await sql<OrderRow[]>`
    select ${ORDER_SELECT(sql)}
    from orders.orders
    where true
      ${input.passengerId ? sql`and passenger_id = ${input.passengerId}::uuid` : sql``}
      ${input.driverId ? sql`and driver_id = ${input.driverId}::uuid` : sql``}
      ${input.status ? sql`and status = ${input.status}` : sql``}
      ${input.cursor ? sql`and (created_at, id) < (${input.cursor.createdAt}, ${input.cursor.id}::uuid)` : sql``}
    order by created_at desc, id desc
    limit ${input.limit + 1}
  `;

  const hasMore = rows.length > input.limit;
  const page = hasMore ? rows.slice(0, input.limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map(toOrderDto),
    nextCursor: hasMore && last ? encodeOrderCursor(last.createdAt, last.id) : null,
  };
}
