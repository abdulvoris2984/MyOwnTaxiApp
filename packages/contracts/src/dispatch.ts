import { z } from "zod";
import { VehicleClassCode } from "./drivers";
import { OrderDto } from "./orders";

const Uuid = z.uuid();
const Currency = z.string().min(3).max(4);

export const DispatchStrategy = z.enum(["sequential", "broadcast", "batch"]);
export type DispatchStrategy = z.infer<typeof DispatchStrategy>;

export const BatchSolverKind = z.enum(["hungarian", "greedy"]);
export type BatchSolverKind = z.infer<typeof BatchSolverKind>;

export const DispatchSessionStatus = z.enum(["active", "completed", "failed", "cancelled"]);
export type DispatchSessionStatus = z.infer<typeof DispatchSessionStatus>;

export const OfferStatus = z.enum(["pending", "accepted", "declined", "expired", "cancelled", "failed"]);
export type OfferStatus = z.infer<typeof OfferStatus>;

export const DeclineReason = z.enum(["too_far", "bad_area", "busy", "other"]);
export type DeclineReason = z.infer<typeof DeclineReason>;

export const DriverOfferDto = z.object({
  offerId: Uuid,
  orderId: Uuid,
  status: OfferStatus,
  round: z.number().int().positive(),
  rank: z.number().int().positive(),
  vehicleClass: VehicleClassCode,
  priceMinor: z.number().int().nonnegative(),
  currency: Currency,
  pickup: z.object({
    street: z.string(),
    lat: z.number(),
    lon: z.number(),
    distanceM: z.number().int().nonnegative(),
    etaS: z.number().int().nonnegative(),
  }),
  dropoffArea: z.string().nullable(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  serverTime: z.iso.datetime(),
});
export type DriverOfferDto = z.infer<typeof DriverOfferDto>;

export const CurrentOfferResponse = z.object({
  offer: DriverOfferDto.nullable(),
  acceptanceRate: z.number().min(0).max(1).nullable(),
});
export type CurrentOfferResponse = z.infer<typeof CurrentOfferResponse>;

export const AcceptOfferResponse = z.object({
  order: OrderDto,
});
export type AcceptOfferResponse = z.infer<typeof AcceptOfferResponse>;

export const DeclineOfferBody = z.object({
  reason: DeclineReason.default("other"),
});
export type DeclineOfferBody = z.infer<typeof DeclineOfferBody>;

export const DispatchCandidateSnapshot = z.object({
  driverId: Uuid,
  distanceM: z.number().int().nonnegative(),
  etaS: z.number().int().nonnegative(),
  idleMin: z.number().nonnegative(),
  score: z.number(),
  headingDeg: z.number().nullable().optional(),
});
export type DispatchCandidateSnapshot = z.infer<typeof DispatchCandidateSnapshot>;

export const DispatchOfferRowDto = z.object({
  id: Uuid,
  orderId: Uuid,
  driverId: Uuid,
  vehicleId: Uuid,
  round: z.number().int().positive(),
  rank: z.number().int().positive(),
  etaS: z.number().int().nonnegative(),
  distanceM: z.number().int().nonnegative(),
  score: z.number(),
  status: OfferStatus,
  declineReason: z.string().nullable(),
  fence: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  respondedAt: z.iso.datetime().nullable(),
});
export type DispatchOfferRowDto = z.infer<typeof DispatchOfferRowDto>;

export const DispatchSessionInspectResponse = z.object({
  session: z.object({
    orderId: Uuid,
    status: DispatchSessionStatus,
    round: z.number().int().positive(),
    radiusM: z.number().int().positive(),
    excludedDriverIds: z.array(Uuid),
    offersCount: z.number().int().nonnegative(),
    strategy: DispatchStrategy,
    fence: z.number().int().nonnegative(),
    version: z.number().int().positive(),
    startedAt: z.iso.datetime(),
    completedAt: z.iso.datetime().nullable(),
    nextStepAt: z.iso.datetime().nullable(),
    candidates: z.array(DispatchCandidateSnapshot),
  }),
  offers: z.array(DispatchOfferRowDto),
});
export type DispatchSessionInspectResponse = z.infer<typeof DispatchSessionInspectResponse>;

export const DispatchMetricsResponse = z.object({
  window: z.string(),
  totalSessions: z.number().int().nonnegative(),
  assignedCount: z.number().int().nonnegative(),
  noDriversCount: z.number().int().nonnegative(),
  assignP50S: z.number().nullable(),
  assignP95S: z.number().nullable(),
  offersPerOrder: z.number(),
  acceptanceRate: z.number().nullable(),
  noDriversRate: z.number(),
  avgEtaS: z.number().nullable(),
  avgRadiusM: z.number().nullable(),
  reconcilerFixes: z.number().int().nonnegative(),
});
export type DispatchMetricsResponse = z.infer<typeof DispatchMetricsResponse>;

export const DispatchConfigDto = z.object({
  strategy: DispatchStrategy,
  offerTtlS: z.number().int().min(2).max(60),
  radiiM: z.array(z.number().int().min(300).max(25_000)).min(1).max(6),
  maxCandidates: z.number().int().min(1).max(50),
  roundPauseS: z.number().min(0.2).max(30),
  idleBonusWeight: z.number().min(0).max(60),
  allowClassUpgrade: z.boolean(),
  broadcastFanout: z.number().int().min(1).max(10),
  declineCooldownS: z.number().int().min(0).max(120),
  batchWindowS: z.number().min(0.5).max(15).default(3),
  solver: BatchSolverKind.default("hungarian"),
  maxEtaS: z.number().int().min(120).max(3600).default(900),
  chaining: z.boolean().default(true),
  solverBudgetMs: z.number().int().min(1).max(5000).default(500),
  waitPenaltyWeight: z.number().min(0).max(5).default(0.5),
});
export type DispatchConfigDto = z.infer<typeof DispatchConfigDto>;

export const DispatchChaosDto = z.object({
  lockTtlMs: z.number().int().min(100).max(60_000),
  pauseBeforeAssignCommitMs: z.number().int().min(0).max(10_000),
  dropOfferEvents: z.boolean(),
  failRedisAfterAccept: z.boolean(),
  skipOfferTimeoutJob: z.boolean(),
});
export type DispatchChaosDto = z.infer<typeof DispatchChaosDto>;

export const InvariantsReportResponse = z.object({
  ok: z.boolean(),
  violations: z.array(z.string()),
  checkedAt: z.iso.datetime(),
});
export type InvariantsReportResponse = z.infer<typeof InvariantsReportResponse>;

export const SetDriverDestinationBody = z.object({
  lat: z.number().min(-85).max(85),
  lon: z.number().min(-180).max(180),
});
export type SetDriverDestinationBody = z.infer<typeof SetDriverDestinationBody>;

export const DriverDestinationDto = z.object({
  active: z.boolean(),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
  usesLeftToday: z.number().int().min(0).max(2),
});
export type DriverDestinationDto = z.infer<typeof DriverDestinationDto>;

export const DispatchBatchSummaryDto = z.object({
  id: Uuid,
  serviceAreaId: Uuid,
  partitionKey: z.string().nullable(),
  startedAt: z.iso.datetime(),
  ordersCount: z.number().int().nonnegative(),
  driversCount: z.number().int().nonnegative(),
  pairsCount: z.number().int().nonnegative(),
  osrmMs: z.number().int().nonnegative(),
  solverMs: z.number().int().nonnegative(),
  totalMs: z.number().int().nonnegative(),
  solver: z.enum(["hungarian", "greedy", "greedy_fallback"]),
  matchedCount: z.number().int().nonnegative(),
  totalCostS: z.number().int().nonnegative(),
  greedyCostS: z.number().int().nonnegative().nullable(),
});
export type DispatchBatchSummaryDto = z.infer<typeof DispatchBatchSummaryDto>;

export const DispatchBatchMatchDto = z.object({
  orderId: Uuid,
  driverId: Uuid,
  costS: z.number().int().nonnegative(),
  etaS: z.number().int().nonnegative(),
  chained: z.boolean(),
  offerId: Uuid.nullable(),
});
export type DispatchBatchMatchDto = z.infer<typeof DispatchBatchMatchDto>;

export const DispatchBatchDetailResponse = z.object({
  batch: DispatchBatchSummaryDto,
  matches: z.array(DispatchBatchMatchDto),
});
export type DispatchBatchDetailResponse = z.infer<typeof DispatchBatchDetailResponse>;
