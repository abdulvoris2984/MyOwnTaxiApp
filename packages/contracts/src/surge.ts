import { z } from "zod";

export const SurgeQuoteInfo = z.object({
  multiplier: z.number().min(1).max(5),
  cell: z.string(),
  version: z.number().int().nonnegative(),
  requiresConfirmation: z.boolean(),
  basePriceMinor: z.number().int().nonnegative(),
  explanation: z.string(),
});
export type SurgeQuoteInfo = z.infer<typeof SurgeQuoteInfo>;

export const SurgeHeatmapCell = z.object({
  h3: z.string(),
  m: z.number().min(1).max(5),
});
export type SurgeHeatmapCell = z.infer<typeof SurgeHeatmapCell>;

export const SurgeHeatmapResponse = z.object({
  area: z.string(),
  version: z.number().int().nonnegative(),
  computedAt: z.iso.datetime().nullable(),
  res: z.number().int().min(7).max(9),
  emergency: z.boolean(),
  cells: z.array(SurgeHeatmapCell),
});
export type SurgeHeatmapResponse = z.infer<typeof SurgeHeatmapResponse>;

export const SurgeWeightsDto = z.object({
  eyeballs: z.number().min(0).max(10),
  searching: z.number().min(0).max(10),
  unfulfilled: z.number().min(0).max(10),
  neighborSupply: z.number().min(0).max(2),
  finishingSupply: z.number().min(0).max(2),
});
export type SurgeWeightsDto = z.infer<typeof SurgeWeightsDto>;

export const SurgeConfigDto = z.object({
  serviceAreaId: z.uuid(),
  areaCode: z.string(),
  enabled: z.boolean(),
  emergency: z.boolean(),
  resolution: z.number().int().min(7).max(9),
  tickS: z.number().int().min(5).max(300),
  windowS: z.number().int().min(60).max(1800),
  weights: SurgeWeightsDto,
  alpha: z.number().min(0).max(20),
  beta: z.number().positive().max(20),
  ewmaLambda: z.number().positive().max(1),
  spatialWeight: z.number().min(0).max(1),
  hysteresisStep: z.number().min(0).max(1),
  curve: z.array(z.tuple([z.number().min(0), z.number().min(1).max(5)])).min(2),
  maxMultiplier: z.number().min(1).max(5),
  confirmThreshold: z.number().min(1).max(5),
  minDemand: z.number().int().min(1).max(100),
  version: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
  updatedBy: z.string(),
});
export type SurgeConfigDto = z.infer<typeof SurgeConfigDto>;

export const UpdateSurgeConfigBody = SurgeConfigDto.omit({
  serviceAreaId: true,
  areaCode: true,
  version: true,
  updatedAt: true,
  updatedBy: true,
})
  .partial()
  .extend({
    reason: z.string().max(200).optional(),
  });
export type UpdateSurgeConfigBody = z.infer<typeof UpdateSurgeConfigBody>;

export const SurgeEmergencyBody = z.object({
  area: z.string().min(2).max(16).default("tas"),
  enabled: z.boolean(),
  reason: z.string().max(200).optional(),
});
export type SurgeEmergencyBody = z.infer<typeof SurgeEmergencyBody>;

export const SurgeOverrideBody = z.object({
  area: z.string().min(2).max(16).default("tas"),
  cell: z.string().min(10).max(20),
  multiplier: z.number().min(1).max(5),
  ttlS: z.number().int().min(5).max(3600).default(300),
});
export type SurgeOverrideBody = z.infer<typeof SurgeOverrideBody>;

export const SurgeCellHistoryPoint = z.object({
  computedAt: z.iso.datetime(),
  eyeballs: z.number().int().nonnegative(),
  searching: z.number().int().nonnegative(),
  unfulfilled: z.number().int().nonnegative(),
  supply: z.number().nonnegative(),
  pressure: z.number().nonnegative(),
  rawMultiplier: z.number(),
  smoothedMultiplier: z.number(),
  publishedMultiplier: z.number(),
});
export type SurgeCellHistoryPoint = z.infer<typeof SurgeCellHistoryPoint>;

export const SurgeCellHistoryResponse = z.object({
  h3: z.string(),
  points: z.array(SurgeCellHistoryPoint),
});
export type SurgeCellHistoryResponse = z.infer<typeof SurgeCellHistoryResponse>;

export const SurgeConversionBucket = z.object({
  bucket: z.string(),
  minMultiplier: z.number(),
  maxMultiplier: z.number(),
  quotesCount: z.number().int().nonnegative(),
  ordersCount: z.number().int().nonnegative(),
  conversionRate: z.number().min(0).max(1),
});
export type SurgeConversionBucket = z.infer<typeof SurgeConversionBucket>;

export const SurgeConversionResponse = z.object({
  buckets: z.array(SurgeConversionBucket),
});
export type SurgeConversionResponse = z.infer<typeof SurgeConversionResponse>;

export const SurgeTickResult = z.object({
  area: z.string(),
  version: z.number().int().nonnegative(),
  activeCells: z.number().int().nonnegative(),
  surgedCells: z.number().int().nonnegative(),
  maxMultiplier: z.number(),
  tookMs: z.number().nonnegative(),
});
export type SurgeTickResult = z.infer<typeof SurgeTickResult>;
