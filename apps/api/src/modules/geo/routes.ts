import { MapConfig, ResolveQuery, ResolveResponse, ServiceAreaCollection, TilesMode } from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { getFlag } from "../dev";
import { resolvePoint } from "./service-areas.repository";
import { getServiceAreas } from "./service-areas.service";

const OPENFREEMAP = "https://tiles.openfreemap.org/styles";

export function registerGeoRoutes(app: App, deps: AppDeps): void {
  // Откуда фронтенду брать карту. Переключается фича-флагом tiles.mode — без пересборки фронта.
  app.get(
    "/api/v1/config/map",
    { schema: { tags: ["geo"], summary: "Настройки карты: источник тайлов и стили", response: { 200: MapConfig } } },
    async () => {
      const flag = await getFlag(deps.sql, "tiles.mode");
      const requested = TilesMode.safeParse(flag?.enabled ? flag.payload.mode : undefined);
      const mode = requested.success ? requested.data : "openfreemap";

      if (mode === "pmtiles") {
        const base = deps.config.tilesBaseUrl;
        return {
          tiles: { mode, pmtilesUrl: `${base}/tiles/${deps.config.serviceArea}.pmtiles` },
          styles: { light: `${base}/styles/taxi-light.json`, dark: `${base}/styles/taxi-dark.json` },
          rewriteLabelsTo: null, // наши стили уже на русском
          attribution: "© OpenStreetMap contributors · Protomaps",
          minZoom: 9,
          maxZoom: 19,
        };
      }
      return {
        tiles: { mode, pmtilesUrl: null },
        styles: { light: `${OPENFREEMAP}/positron`, dark: `${OPENFREEMAP}/dark` },
        rewriteLabelsTo: "ru", // в стилях OpenFreeMap подписи «латиница + оригинал»
        attribution: "© OpenStreetMap contributors · OpenFreeMap",
        minZoom: 9,
        maxZoom: 19,
      };
    },
  );

  // Зоны обслуживания с HTTP-кэшированием: ETag + If-None-Match → 304 без тела
  app.get(
    "/api/v1/geo/service-areas",
    {
      schema: {
        tags: ["geo"],
        summary: "Зоны обслуживания (GeoJSON)",
        response: { 200: ServiceAreaCollection, 304: z.null().describe("Не изменилось — бери из своего кэша") },
      },
    },
    async (request, reply) => {
      const { body, etag, cached } = await getServiceAreas(deps);
      reply
        .header("etag", etag)
        .header("cache-control", "public, max-age=300")
        .header("x-cache", cached ? "hit" : "miss");
      if (request.headers["if-none-match"] === etag) {
        return reply.code(304).send(null); // у 304 тела не бывает — Node его и не отправит
      }
      return body;
    },
  );

  app.get(
    "/api/v1/geo/service-areas/resolve",
    {
      schema: {
        tags: ["geo"],
        summary: "Внутри ли точка зоны обслуживания",
        querystring: ResolveQuery,
        response: { 200: ResolveResponse },
      },
    },
    async (request) => resolvePoint(deps.sql, request.query.lat, request.query.lon),
  );
}
