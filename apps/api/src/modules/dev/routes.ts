import {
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
import { listFlags, upsertFlag } from "./flags.repository";

/** Отладочные эндпоинты. Регистрируются только вне production (см. app.ts). */
export function registerDevRoutes(app: App, deps: AppDeps): void {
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
}
