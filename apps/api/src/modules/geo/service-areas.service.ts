import { createHash } from "node:crypto";
import { ServiceAreaCollection } from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import { listServiceAreas } from "./service-areas.repository";

/** Суффикс v1 — версия формата: поменяли структуру ответа → новый ключ, старый кэш умрёт сам по TTL. */
export const SERVICE_AREAS_CACHE_KEY = "geo:service_areas:v1";
export const SERVICE_AREAS_ETAG_KEY = "geo:service_areas:etag:v1";
const CACHE_TTL_S = 3600;

export type CachedServiceAreas = { body: ServiceAreaCollection; etag: string; cached: boolean };

const etagOf = (json: string) => `"${createHash("sha1").update(json).digest("hex").slice(0, 16)}"`;

/**
 * Паттерн cache-aside: сначала смотрим в Redis; промах → читаем PostgreSQL → кладём в Redis с TTL.
 * Redis — только ускоритель: если он недоступен, просто идём в базу (ответ не ломается).
 */
export async function getServiceAreas(deps: Pick<AppDeps, "sql" | "redis" | "log">): Promise<CachedServiceAreas> {
  try {
    const [json, etag] = await deps.redis.mget(SERVICE_AREAS_CACHE_KEY, SERVICE_AREAS_ETAG_KEY);
    if (json && etag) {
      return { body: ServiceAreaCollection.parse(JSON.parse(json)), etag, cached: true };
    }
  } catch (err) {
    deps.log.warn({ err: (err as Error).message }, "кэш зон недоступен — читаю из базы");
  }

  const body = await listServiceAreas(deps.sql);
  const json = JSON.stringify(body);
  const etag = etagOf(json);
  try {
    await deps.redis
      .multi()
      .set(SERVICE_AREAS_CACHE_KEY, json, "EX", CACHE_TTL_S)
      .set(SERVICE_AREAS_ETAG_KEY, etag, "EX", CACHE_TTL_S)
      .exec();
  } catch {
    // не смогли закэшировать — не страшно
  }
  return { body, etag, cached: false };
}

/** Сбросить кэш (при изменении зон). */
export async function invalidateServiceAreas(deps: Pick<AppDeps, "redis">): Promise<void> {
  await deps.redis.del(SERVICE_AREAS_CACHE_KEY, SERVICE_AREAS_ETAG_KEY);
}
