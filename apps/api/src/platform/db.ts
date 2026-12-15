import type { Logger } from "pino";
import postgres from "postgres";
import type { Config } from "./config";
import { sleep, withTimeout } from "./timeout";

export type Sql = postgres.Sql;

/**
 * Пул соединений с PostgreSQL: заранее открытые соединения переиспользуются запросами.
 * statement_timeout и idle_in_transaction_session_timeout — страховка от «вечных» запросов и транзакций.
 */
export function createDb(config: Pick<Config, "db" | "instanceId">): Sql {
  return postgres(config.db.url, {
    max: config.db.poolMax,
    connect_timeout: 5,
    idle_timeout: 60,
    onnotice: () => {},
    connection: {
      application_name: `yc-${config.instanceId}`,
      statement_timeout: config.db.statementTimeoutMs,
      idle_in_transaction_session_timeout: 10_000,
      timezone: "UTC",
    },
  });
}

/**
 * Ждём базу при старте с экспоненциальной задержкой (200 мс, 400 мс, 800 мс… потолок 5 с, всего ≤ 30 с).
 * Без этого API, запущенный раньше PostgreSQL, сразу падал бы с ECONNREFUSED.
 */
export async function waitForDb(sql: Sql, log: Logger, maxWaitMs = 30_000): Promise<void> {
  const started = Date.now();
  let delay = 200;
  for (let attempt = 1; ; attempt++) {
    try {
      await sql`select 1`;
      if (attempt > 1) log.info({ attempt }, "PostgreSQL доступен");
      return;
    } catch (err) {
      if (Date.now() - started + delay > maxWaitMs) throw err;
      log.warn({ attempt, retryInMs: delay, err: (err as Error).message }, "PostgreSQL недоступен, повтор");
      await sleep(delay);
      delay = Math.min(delay * 2, 5_000);
    }
  }
}

export type DbCheck = { ok: boolean; latencyMs: number | null; postgis: string | null; error?: string };

export async function checkDb(sql: Sql, timeoutMs = 500): Promise<DbCheck> {
  const started = performance.now();
  try {
    const [row] = await withTimeout(sql<{ v: string }[]>`select postgis_lib_version() as v`, timeoutMs, "postgres");
    return { ok: true, latencyMs: Math.round(performance.now() - started), postgis: row?.v ?? null };
  } catch (err) {
    return { ok: false, latencyMs: null, postgis: null, error: (err as Error).message };
  }
}
