import {
  DevCacheFlushResponse,
  DevForceOpenBody,
  DevGeoInspectQuery,
  DevGeoInspectResponse,
  DevGeoProvidersResponse,
  DevProviderParams,
  DevUserList,
  FeatureFlag,
  FeatureFlagList,
  FeatureFlagParams,
  FeatureFlagUpdate,
  type Instance,
  InstanceList,
} from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import { INSTANCE_KEY_PREFIX } from "../../platform/heartbeat";
import type { App } from "../../platform/http";
import type { GeocodingGateway } from "../geo";
import { createRequireUser, getAuthUser, listUsers } from "../identity";
import { listFlags, upsertFlag } from "./flags.repository";

/** Отладочные эндпоинты. Регистрируются только вне production (см. app.ts). */
export function registerDevRoutes(app: App, deps: AppDeps, geocoding: GeocodingGateway): void {
  const requireUser = createRequireUser(deps);

  app.get(
    "/api/v1/dev/flags",
    { schema: { tags: ["dev"], summary: "Список фича-флагов", response: { 200: FeatureFlagList } } },
    async () => ({ items: await listFlags(deps.sql) }),
  );

  app.put(
    "/api/v1/dev/flags/:key",
    {
      schema: {
        tags: ["dev"],
        summary: "Включить/выключить фича-флаг",
        params: FeatureFlagParams,
        body: FeatureFlagUpdate,
        response: { 200: FeatureFlag },
      },
    },
    async (request) => {
      const flag = await upsertFlag(deps.sql, request.params.key, request.body);
      request.log.info({ key: flag.key, enabled: flag.enabled }, "фича-флаг изменён");
      return flag;
    },
  );

  app.get(
    "/api/v1/dev/instances",
    { schema: { tags: ["dev"], summary: "Живые экземпляры API (heartbeat в Redis)", response: { 200: InstanceList } } },
    async () => {
      const keys: string[] = [];
      let cursor = "0";
      // SCAN, а не KEYS: KEYS блокирует Redis на время обхода всех ключей
      do {
        const [next, batch] = await deps.redis.scan(cursor, "MATCH", `${INSTANCE_KEY_PREFIX}*`, "COUNT", 100);
        cursor = next;
        keys.push(...batch);
      } while (cursor !== "0");

      const items: Instance[] = [];
      for (const key of keys) {
        const [h, ttl] = await Promise.all([deps.redis.hgetall(key), deps.redis.ttl(key)]);
        if (!h.instanceId) continue;
        items.push({
          instanceId: h.instanceId,
          version: h.version ?? "unknown",
          pid: Number(h.pid ?? 0),
          startedAt: h.startedAt ?? new Date(0).toISOString(),
          lastBeatAt: h.lastBeatAt ?? new Date(0).toISOString(),
          ttlS: ttl,
        });
      }
      return { items };
    },
  );

  app.get(
    "/api/v1/dev/users",
    {
      schema: { tags: ["dev"], summary: "Сидированные пользователи для X-Dev-User-Id", response: { 200: DevUserList } },
    },
    async () => ({ items: await listUsers(deps.sql) }),
  );

  app.get(
    "/api/v1/dev/geo/providers",
    {
      schema: {
        tags: ["dev"],
        summary: "Состояние геокодеров, их circuit breaker'ов и метрика качества поиска (MRR)",
        response: { 200: DevGeoProvidersResponse },
      },
    },
    async () => geocoding.getProvidersStatus(),
  );

  app.post(
    "/api/v1/dev/geo/providers/:name/force-open",
    {
      schema: {
        tags: ["dev"],
        summary: "Принудительно открыть circuit breaker геокодера (тест деградации)",
        params: DevProviderParams,
        body: DevForceOpenBody.optional(),
        response: { 200: DevGeoProvidersResponse },
      },
    },
    async (request) => {
      const durationMs = request.body?.durationMs ?? 15_000;
      geocoding.forceOpenProvider(request.params.name, durationMs);
      request.log.warn({ provider: request.params.name, durationMs }, "circuit breaker геокодера открыт вручную");
      return geocoding.getProvidersStatus();
    },
  );

  app.post(
    "/api/v1/dev/geo/providers/:name/reset",
    {
      schema: {
        tags: ["dev"],
        summary: "Сбросить circuit breaker геокодера обратно в closed",
        params: DevProviderParams,
        response: { 200: DevGeoProvidersResponse },
      },
    },
    async (request) => {
      geocoding.resetProvider(request.params.name);
      return geocoding.getProvidersStatus();
    },
  );

  app.post(
    "/api/v1/dev/geo/cache/flush",
    {
      schema: {
        tags: ["dev"],
        summary: "Очистить кэш геокодинга в Redis (SCAN + UNLINK)",
        response: { 200: DevCacheFlushResponse },
      },
    },
    async () => ({ deletedKeys: await geocoding.flushCache() }),
  );

  app.get(
    "/api/v1/dev/geo/inspect",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["dev"],
        summary: "Сравнить сырой JSON провайдера и нормализованный ответ нашего шлюза",
        querystring: DevGeoInspectQuery,
        response: { 200: DevGeoInspectResponse },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return geocoding.inspectRawAndNormalized(user.id, request.query);
    },
  );
}
