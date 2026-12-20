import type { AppDeps } from "../../deps";
import { withLease } from "../../platform/jobs/lease";
import type { DriversService } from "./drivers.service";
import { deleteStaleRefreshTokens } from "./sessions.repository";

export const IDENTITY_JOB_NAMES = ["driver-documents-expiry", "auth-tokens-cleanup"] as const;
export type IdentityJobName = (typeof IDENTITY_JOB_NAMES)[number];

export type JobRunResult = { job: IdentityJobName; acquired: boolean; affected: number; tookMs: number };

type JobDeps = Pick<AppDeps, "sql" | "redis" | "clock" | "log">;

const LEASE_TTL_MS = 5 * 60_000;

/** Один запуск задачи под арендой в Redis (несколько экземпляров API не сделают работу дважды). */
export async function runIdentityJob(
  deps: JobDeps,
  drivers: DriversService,
  job: IdentityJobName,
): Promise<JobRunResult> {
  const started = performance.now();
  const result = await withLease(deps.redis, job, LEASE_TTL_MS, async () => {
    if (job === "driver-documents-expiry") return drivers.suspendExpired();
    return deleteStaleRefreshTokens(deps.sql, deps.clock.now());
  });
  const tookMs = Math.round(performance.now() - started);
  const affected = result.acquired ? result.value : 0;
  deps.log.info({ job, acquired: result.acquired, affected, tookMs }, "фоновая задача выполнена");
  return { job, acquired: result.acquired, affected, tookMs };
}

/**
 * Периодический запуск (раз в час). Таймер — в server.ts, а не в buildApp: в тестах задачи
 * вызываются явно, без фоновых таймеров. unref() — таймер не держит процесс при остановке.
 */
export function startIdentityJobs(deps: JobDeps, drivers: DriversService, intervalMs = 60 * 60_000): { stop(): void } {
  const tick = () => {
    for (const job of IDENTITY_JOB_NAMES) {
      runIdentityJob(deps, drivers, job).catch((err) =>
        deps.log.error({ err, job }, "фоновая задача завершилась с ошибкой"),
      );
    }
  };
  const first = setTimeout(tick, 30_000);
  const timer = setInterval(tick, intervalMs);
  first.unref();
  timer.unref();
  return {
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
