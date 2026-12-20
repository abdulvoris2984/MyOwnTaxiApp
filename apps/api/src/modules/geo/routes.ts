import {
  AutocompleteQuery,
  AutocompleteResponse,
  MapConfig,
  RecentPlace,
  RecentPlaceList,
  RecentPlacesQuery,
  RecentPlaceUpsert,
  ResolvedPlace,
  ResolvePlaceBody,
  ResolveQuery,
  ResolveResponse,
  ReverseQuery,
  ReverseResponse,
  SavedPlace,
  SavedPlaceCreate,
  SavedPlaceList,
  SavedPlaceParams,
  SavedPlaceUpdate,
  SearchFeedbackBody,
  ServiceAreaCollection,
  TilesMode,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { getFlag } from "../dev";
import { createRequireUser, getAuthUser } from "../identity";
import type { GeocodingGateway } from "./geocoding.service";
import {
  createSavedPlace,
  deleteSavedPlace,
  listRecentPlaces,
  listSavedPlaces,
  recordSearchFeedback,
  updateSavedPlace,
  upsertRecentPlace,
} from "./places.repository";
import { resolvePoint } from "./service-areas.repository";
import { getServiceAreas } from "./service-areas.service";

const OPENFREEMAP = "https://tiles.openfreemap.org/styles";

export function registerGeoRoutes(app: App, deps: AppDeps, geocoding: GeocodingGateway): void {
  const requireUser = createRequireUser(deps);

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

  // --- Фаза 2: Геокодинг и пользовательские места (требуют входа: Bearer access-токен, Фаза 4) ---

  app.get(
    "/api/v1/geo/autocomplete",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["geo"],
        summary: "Подсказки адресов и POI с кэшем, rate limit и персональным ранжированием",
        querystring: AutocompleteQuery,
        response: { 200: AutocompleteResponse },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return geocoding.autocomplete(user.id, request.query);
    },
  );

  app.get(
    "/api/v1/geo/reverse",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["geo"],
        summary: "Обратный геокодинг: адрес под пином с кэшированием по ячейке H3 r12",
        querystring: ReverseQuery,
        response: { 200: ReverseResponse },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return geocoding.reverse(user.id, request.query);
    },
  );

  app.post(
    "/api/v1/geo/places/resolve",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["geo"],
        summary: "Зафиксировать выбранную подсказку или точку пина в geo.places (upsert)",
        body: ResolvePlaceBody,
        response: { 200: ResolvedPlace },
      },
    },
    async (request) => geocoding.resolvePlace(request.body),
  );

  app.post(
    "/api/v1/geo/search-feedback",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["geo"],
        summary: "Отправить статистику сессии поиска для расчёта MRR",
        body: SearchFeedbackBody,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const user = getAuthUser(request);
      await recordSearchFeedback(deps.sql, deps.clock, user.id, request.body);
      return reply.code(204).send(null);
    },
  );

  app.get(
    "/api/v1/me/places/saved",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["places"],
        summary: "Мои сохранённые места («Дом», «Работа», «Избранное»)",
        response: { 200: SavedPlaceList },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return { items: await listSavedPlaces(deps.sql, user.id) };
    },
  );

  app.post(
    "/api/v1/me/places/saved",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["places"],
        summary: "Добавить сохранённое место (повторный home/work → 409 SAVED_PLACE_KIND_TAKEN)",
        body: SavedPlaceCreate,
        response: { 201: SavedPlace },
      },
    },
    async (request, reply) => {
      const user = getAuthUser(request);
      const created = await createSavedPlace(deps.sql, deps.clock, user.id, request.body);
      return reply.code(201).send(created);
    },
  );

  app.patch(
    "/api/v1/me/places/saved/:id",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["places"],
        summary: "Обновить сохранённое место (подъезд, комментарий, метку или адрес)",
        params: SavedPlaceParams,
        body: SavedPlaceUpdate,
        response: { 200: SavedPlace },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return updateSavedPlace(deps.sql, deps.clock, user.id, request.params.id, request.body);
    },
  );

  app.delete(
    "/api/v1/me/places/saved/:id",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["places"],
        summary: "Удалить сохранённое место (чужой id → 404 NOT_FOUND)",
        params: SavedPlaceParams,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const user = getAuthUser(request);
      await deleteSavedPlace(deps.sql, user.id, request.params.id);
      return reply.code(204).send(null);
    },
  );

  app.get(
    "/api/v1/me/places/recent",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["places"],
        summary: "Недавние адреса подачи или назначения",
        querystring: RecentPlacesQuery,
        response: { 200: RecentPlaceList },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return { items: await listRecentPlaces(deps.sql, user.id, request.query.role, request.query.limit) };
    },
  );

  app.post(
    "/api/v1/me/places/recent",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["places"],
        summary: "Записать/инкрементировать недавний адрес при подтверждении точки",
        body: RecentPlaceUpsert,
        response: { 200: RecentPlace },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return upsertRecentPlace(deps.sql, deps.clock, user.id, request.body);
    },
  );
}
