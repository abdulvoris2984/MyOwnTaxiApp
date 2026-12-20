import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Sql } from "../../platform/db";
import { isSessionRevokedInDb } from "./sessions.repository";

/**
 * Denylist отозванных сессий (ADR 0020). JWT нельзя «отозвать» — он валиден до exp.
 * Поэтому при выходе или блокировке кладём sid в Redis на время жизни access-токена,
 * а проверка на каждом запросе — один GET (~0,2 мс). Когда ключ истечёт, токены этой сессии уже мертвы.
 */
export const revokedSidKey = (sid: string) => `auth:revoked-sid:${sid}`;

export async function denySessions(redis: Redis, sids: readonly string[], ttlS: number): Promise<void> {
  if (sids.length === 0) return;
  const multi = redis.multi();
  for (const sid of sids) multi.set(revokedSidKey(sid), "1", "EX", ttlS);
  await multi.exec();
}

/**
 * Отозвана ли сессия. Redis — быстрый кэш; если он недоступен, спрашиваем источник истины — PostgreSQL
 * (ADR 0002: потеря Redis не должна ни терять данные, ни пропускать отозванные сессии).
 */
export async function isSessionDenied(deps: { redis: Redis; sql: Sql; log: Logger }, sid: string): Promise<boolean> {
  try {
    return (await deps.redis.exists(revokedSidKey(sid))) === 1;
  } catch (err) {
    deps.log.warn({ err: (err as Error).message }, "denylist в Redis недоступен — проверяю сессию в PostgreSQL");
    return isSessionRevokedInDb(deps.sql, sid);
  }
}
