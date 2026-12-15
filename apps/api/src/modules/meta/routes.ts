import { MetaResponse } from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";

export function registerMetaRoutes(app: App, deps: AppDeps): void {
  app.get(
    "/api/v1/meta",
    { schema: { tags: ["meta"], summary: "Версия и время сервера", response: { 200: MetaResponse } } },
    async () => ({
      apiVersion: "v1" as const,
      build: { version: deps.version, gitSha: deps.config.gitSha },
      instanceId: deps.config.instanceId,
      serverTime: deps.clock.now().toISOString(),
    }),
  );
}
