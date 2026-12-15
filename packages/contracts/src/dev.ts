import { z } from "zod";

/** Ключ фича-флага: строчные латинские буквы, цифры, точки и подчёркивания — `dispatch.algorithm`. */
export const FeatureFlagKey = z
  .string()
  .regex(/^[a-z0-9_.]+$/, "Только a-z, 0-9, точка и _")
  .max(100);

export const FeatureFlag = z.object({
  key: FeatureFlagKey,
  enabled: z.boolean(),
  payload: z.record(z.string(), z.unknown()),
  description: z.string().nullable(),
  updatedAt: z.iso.datetime(),
});
export type FeatureFlag = z.infer<typeof FeatureFlag>;

/** GET /api/v1/dev/flags */
export const FeatureFlagList = z.object({ items: z.array(FeatureFlag) });
export type FeatureFlagList = z.infer<typeof FeatureFlagList>;

/** PUT /api/v1/dev/flags/:key — путь */
export const FeatureFlagParams = z.object({ key: FeatureFlagKey });

/** PUT /api/v1/dev/flags/:key — тело */
export const FeatureFlagUpdate = z.object({
  enabled: z.boolean(),
  payload: z.record(z.string(), z.unknown()).optional(),
  description: z.string().max(500).optional(),
});
export type FeatureFlagUpdate = z.infer<typeof FeatureFlagUpdate>;

/** Живой экземпляр API (heartbeat в Redis). */
export const Instance = z.object({
  instanceId: z.string(),
  version: z.string(),
  pid: z.number().int(),
  startedAt: z.iso.datetime(),
  lastBeatAt: z.iso.datetime(),
  ttlS: z.number().int(),
});
export type Instance = z.infer<typeof Instance>;

/** GET /api/v1/dev/instances */
export const InstanceList = z.object({ items: z.array(Instance) });
export type InstanceList = z.infer<typeof InstanceList>;
