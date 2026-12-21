import { z } from "zod";
import { LatLon } from "./common";
import { FareBreakdown } from "./pricing";

export const OrderStatus = z.enum([
  "searching",
  "driver_assigned",
  "driver_arrived",
  "in_progress",
  "completed",
  "cancelled",
  "no_drivers_found",
]);
export type OrderStatus = z.infer<typeof OrderStatus>;

export const ACTIVE_ORDER_STATUSES: readonly OrderStatus[] = [
  "searching",
  "driver_assigned",
  "driver_arrived",
  "in_progress",
];

export const OrderActorType = z.enum(["passenger", "driver", "system", "admin"]);
export type OrderActorType = z.infer<typeof OrderActorType>;

export const PaymentMethod = z.enum(["cash", "card"]);
export type PaymentMethod = z.infer<typeof PaymentMethod>;

export const CancelReason = z.enum([
  "changed_plans",
  "driver_too_far",
  "wrong_car",
  "car_problem",
  "traffic",
  "no_show",
  "passenger_asked",
  "admin_action",
  "other",
]);
export type CancelReason = z.infer<typeof CancelReason>;

export const DriverSnapshot = z.object({
  firstName: z.string(),
  photoKey: z.string().nullable().optional(),
});
export type DriverSnapshot = z.infer<typeof DriverSnapshot>;

export const VehicleSnapshot = z.object({
  make: z.string(),
  model: z.string(),
  color: z.string(),
  plateDisplay: z.string(),
});
export type VehicleSnapshot = z.infer<typeof VehicleSnapshot>;

export const OrderEndpoint = z.object({
  lat: z.number(),
  lon: z.number(),
  title: z.string().nullable(),
  subtitle: z.string().nullable().optional(),
  entrance: z.string().nullable().optional(),
  comment: z.string().nullable().optional(),
});
export type OrderEndpoint = z.infer<typeof OrderEndpoint>;

export const OrderDto = z.object({
  id: z.uuid(),
  passengerId: z.uuid(),
  driverId: z.uuid().nullable(),
  vehicleId: z.uuid().nullable(),
  serviceAreaId: z.uuid(),
  vehicleClass: z.string(),
  status: OrderStatus,
  version: z.number().int().positive(),
  quoteId: z.uuid(),
  tariffId: z.uuid(),
  priceMinor: z.number().int().nonnegative(),
  currency: z.string().length(3),
  priceBreakdown: FareBreakdown,
  surgeMultiplier: z.number().positive(),
  pickup: OrderEndpoint,
  dropoff: OrderEndpoint,
  route: z.object({
    distanceM: z.number().int().nonnegative(),
    durationS: z.number().int().nonnegative(),
    polyline6: z.string(),
  }),
  driver: DriverSnapshot.nullable(),
  vehicle: VehicleSnapshot.nullable(),
  paymentMethod: PaymentMethod,
  createdAt: z.iso.datetime(),
  assignedAt: z.iso.datetime().nullable(),
  arrivedAt: z.iso.datetime().nullable(),
  startedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  cancelledAt: z.iso.datetime().nullable(),
  cancelledBy: OrderActorType.nullable(),
  cancelReason: z.string().nullable(),
  cancelFeeApplicable: z.boolean(),
  searchDeadlineAt: z.iso.datetime(),
  /** Поля Фазы 9 (опциональны до Фазы 9) */
  pickupPin: z.string().nullable().optional(),
  shareToken: z.string().nullable().optional(),
});
export type OrderDto = z.infer<typeof OrderDto>;

export const OrderEventItem = z.object({
  id: z.number().int(),
  orderId: z.uuid(),
  version: z.number().int().positive(),
  type: z.string(),
  fromStatus: OrderStatus.nullable(),
  toStatus: OrderStatus,
  actorType: OrderActorType,
  actorId: z.uuid().nullable(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});
export type OrderEventItem = z.infer<typeof OrderEventItem>;

export const OutboxRowDto = z.object({
  id: z.number().int(),
  eventId: z.uuid(),
  aggregateType: z.string(),
  aggregateId: z.uuid(),
  eventType: z.string(),
  createdAt: z.iso.datetime(),
  publishedAt: z.iso.datetime().nullable(),
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
});
export type OutboxRowDto = z.infer<typeof OutboxRowDto>;

// --- REST: создание, чтение, отмена, действия водителя, админ, dev ---

export const CreateOrderBody = z.object({
  quoteId: z.uuid(),
  pickupEntrance: z.string().trim().max(40).nullable().optional(),
  pickupComment: z.string().trim().max(300).nullable().optional(),
  paymentMethod: PaymentMethod.default("cash"),
  /** Явное согласие пассажира на повышенный коэффициент спроса (при surge >= 1.5, Фаза 11). */
  surgeConfirmed: z.boolean().optional(),
});
export type CreateOrderBody = z.infer<typeof CreateOrderBody>;

export const CreateOrderResponse = z.object({
  order: OrderDto,
});
export type CreateOrderResponse = z.infer<typeof CreateOrderResponse>;

export const OrderActiveResponse = z.object({
  order: OrderDto.nullable(),
});
export type OrderActiveResponse = z.infer<typeof OrderActiveResponse>;

export const OrderIdParams = z.object({ id: z.uuid() });

export const OrderHistoryQuery = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const OrderHistoryResponse = z.object({
  items: z.array(OrderDto),
  nextCursor: z.string().nullable(),
});
export type OrderHistoryResponse = z.infer<typeof OrderHistoryResponse>;

export const OrderEventsResponse = z.object({
  items: z.array(OrderEventItem),
});

export const CancelOrderBody = z.object({
  reason: CancelReason.default("changed_plans"),
  expectedVersion: z.number().int().positive().optional(),
});
export type CancelOrderBody = z.infer<typeof CancelOrderBody>;

export const CancelOrderResponse = z.object({
  order: OrderDto,
  cancelFeeApplicable: z.boolean(),
});
export type CancelOrderResponse = z.infer<typeof CancelOrderResponse>;

export const DriverLocationActionBody = z.object({
  location: LatLon.extend({ accuracyM: z.number().min(0).max(500).default(15) }).optional(),
  pin: z
    .string()
    .regex(/^\d{4}$/)
    .optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export type DriverLocationActionBody = z.infer<typeof DriverLocationActionBody>;

export const DriverCancelOrderBody = z.object({
  reason: CancelReason.default("car_problem"),
  expectedVersion: z.number().int().positive().optional(),
});

export const AdminOrdersQuery = z.object({
  status: OrderStatus.optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const AdminOrderDetailsResponse = z.object({
  order: OrderDto,
  events: z.array(OrderEventItem),
  outbox: z.array(OutboxRowDto),
});
export type AdminOrderDetailsResponse = z.infer<typeof AdminOrderDetailsResponse>;

export const AdminCancelOrderBody = z.object({
  reason: z.string().trim().min(1).max(300).default("Отменено администратором"),
});

export const DevAssignOrderBody = z.object({
  driverId: z.uuid(),
});

export const DevOutboxStatsResponse = z.object({
  pending: z.number().int().nonnegative(),
  oldestPendingAgeMs: z.number().int().nonnegative().nullable(),
  publishedTotal: z.number().int().nonnegative(),
  paused: z.boolean(),
  relayInstance: z.string(),
});
export type DevOutboxStatsResponse = z.infer<typeof DevOutboxStatsResponse>;
