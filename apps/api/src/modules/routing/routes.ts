import { RouteRequestBody, RouteResponse, SnapRequestBody, SnapResponse } from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireUser } from "../identity";
import type { EtaMultiplierContext, RoutingService } from "./routing.service";

export function registerRoutingRoutes(
  app: App,
  deps: AppDeps,
  routing: RoutingService,
  resolveCurrentEta: () => Promise<EtaMultiplierContext>,
): void {
  const requireUser = createRequireUser(deps);

  app.post(
    "/api/v1/routing/snap",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["routing"],
        summary: "Привязать точку к ближайшему ребру дорожного графа OSRM (/nearest)",
        body: SnapRequestBody,
        response: { 200: SnapResponse },
      },
    },
    async (request) => routing.snapPoint(request.body),
  );

  app.post(
    "/api/v1/routing/route",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["routing"],
        summary: "Построить автомобильный маршрут с альтернативами (polyline6, approaches=curb)",
        body: RouteRequestBody,
        response: { 200: RouteResponse },
      },
    },
    async (request) => {
      const eta = await resolveCurrentEta();
      return routing.computeRoute(request.body, { eta, allowApproximateFallback: false });
    },
  );
}
