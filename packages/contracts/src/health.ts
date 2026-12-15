import { z } from "zod";

/** GET /health/live — «процесс жив?» Не трогает базу и Redis. */
export const HealthLive = z.object({
  status: z.literal("ok"),
  uptimeS: z.number().int().nonnegative(),
  eventLoopLagMs: z.number().nonnegative(),
});
export type HealthLive = z.infer<typeof HealthLive>;

const DependencyCheck = z.object({
  ok: z.boolean(),
  latencyMs: z.number().nonnegative().nullable(),
  error: z.string().optional(),
});

/** GET /health/ready — «готов ли принимать трафик?» Проверяет PostgreSQL и Redis. 200 или 503. */
export const HealthReady = z.object({
  status: z.enum(["ready", "not_ready"]),
  checks: z.object({
    postgres: DependencyCheck.extend({ postgis: z.string().nullable() }),
    redis: DependencyCheck,
  }),
});
export type HealthReady = z.infer<typeof HealthReady>;
