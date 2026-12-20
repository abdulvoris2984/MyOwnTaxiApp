import {
  AdminTripInspectResponse,
  ChatListResponse,
  MarkChatReadBody,
  PublicShareTripResponse,
  SendChatMessageBody,
  ShareLinkResponse,
  TripChatMessageDto,
  TripSnapshotResponse,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireFreshRole, createRequireUser, getAuthUser } from "../identity";

const OrderIdParams = z.object({ id: z.uuid() });
const ShareTokenParams = z.object({ token: z.string().min(10).max(128) });

export function registerTripRoutes(app: App, deps: AppDeps): void {
  const trip = deps.trip;
  if (!trip) throw new Error("TripService must be initialized before registering trip routes");

  const requireUser = createRequireUser(deps);
  const requireAdmin = createRequireFreshRole(deps, "admin");

  app.get(
    "/api/v1/orders/:id/trip",
    {
      preHandler: requireUser,
      schema: {
        tags: ["trip"],
        summary: "Снимок живого исполнения поездки (маршрут, прогресс, ожидание, PIN для пассажира)",
        params: OrderIdParams,
        response: { 200: TripSnapshotResponse },
      },
    },
    async (req) => trip.getTripSnapshot(getAuthUser(req), req.params.id),
  );

  // --- Чат пассажир ↔ водитель ---

  app.get(
    "/api/v1/orders/:id/chat",
    {
      preHandler: requireUser,
      schema: {
        tags: ["trip"],
        summary: "История сообщений чата заказа",
        params: OrderIdParams,
        querystring: z.object({ after: z.uuid().optional() }),
        response: { 200: ChatListResponse },
      },
    },
    async (req) => ({ items: await trip.listChat(getAuthUser(req), req.params.id, req.query.after) }),
  );

  app.post(
    "/api/v1/orders/:id/chat",
    {
      preHandler: requireUser,
      schema: {
        tags: ["trip"],
        summary: "Отправить сообщение в чат заказа (идемпотентно по клиентскому id)",
        params: OrderIdParams,
        body: SendChatMessageBody,
        response: {
          200: z.object({ message: TripChatMessageDto }),
          201: z.object({ message: TripChatMessageDto }),
        },
      },
    },
    async (req, reply) => {
      const res = await trip.sendChatMessage(getAuthUser(req), req.params.id, req.body);
      return reply.code(res.created ? 201 : 200).send({ message: res.message });
    },
  );

  app.post(
    "/api/v1/orders/:id/chat/read",
    {
      preHandler: requireUser,
      schema: {
        tags: ["trip"],
        summary: "Отметить сообщения чата прочитанными (квитанция chat.receipt)",
        params: OrderIdParams,
        body: MarkChatReadBody,
        response: { 200: z.object({ marked: z.number().int().nonnegative() }) },
      },
    },
    async (req) => trip.markChatRead(getAuthUser(req), req.params.id, req.body.upToId),
  );

  // --- Публичный шеринг поездки (Capability URL) ---

  app.post(
    "/api/v1/orders/:id/share",
    {
      preHandler: requireUser,
      schema: {
        tags: ["trip"],
        summary: "Создать публичную ссылку на поездку (/share/:token)",
        params: OrderIdParams,
        response: { 201: ShareLinkResponse },
      },
    },
    async (req, reply) => reply.code(201).send(await trip.createShareLink(getAuthUser(req), req.params.id)),
  );

  app.delete(
    "/api/v1/orders/:id/share",
    {
      preHandler: requireUser,
      schema: {
        tags: ["trip"],
        summary: "Отозвать все публичные ссылки заказа",
        params: OrderIdParams,
        response: { 200: z.object({ revoked: z.number().int().nonnegative() }) },
      },
    },
    async (req) => trip.revokeShareLink(getAuthUser(req), req.params.id),
  );

  app.get(
    "/api/v1/share/:token",
    {
      schema: {
        tags: ["trip"],
        summary: "Публичный просмотр поездки по capability URL (без входа и без PII пассажира)",
        params: ShareTokenParams,
        response: { 200: PublicShareTripResponse },
      },
    },
    async (req, reply) => {
      reply.header("Referrer-Policy", "no-referrer");
      reply.header("X-Robots-Tag", "noindex");
      reply.header("Cache-Control", "no-store");
      return trip.getPublicSharedTrip(req.params.token);
    },
  );

  // --- Админ-инспектор поездки ---

  app.get(
    "/api/v1/admin/orders/:id/trip",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["trip", "admin"],
        summary: "Полный разбор поездки для админа (версии маршрутов, флаги, финализация, чат)",
        params: OrderIdParams,
        response: { 200: AdminTripInspectResponse },
      },
    },
    async (req) => trip.getAdminTripInspect(req.params.id),
  );

  // --- Dev-маршруты ---

  if (deps.config.appEnv !== "production") {
    app.get(
      "/api/v1/dev/orders/:id/pin",
      {
        schema: {
          tags: ["dev"],
          summary: "Получить PIN посадки заказа (для ботов симулятора)",
          params: OrderIdParams,
          response: { 200: z.object({ pin: z.string().nullable(), pinEnabled: z.boolean() }) },
        },
      },
      async (req) => trip.getDevPin(req.params.id),
    );

    app.post(
      "/api/v1/dev/trip/:id/finalize",
      {
        schema: {
          tags: ["dev"],
          summary: "Запустить финализацию фактического пробега поездки вручную",
          params: OrderIdParams,
          response: {
            200: z.object({
              actualDistanceM: z.number().int().nonnegative(),
              actualDurationS: z.number().int().nonnegative(),
              matchConfidence: z.number().nullable(),
              finalizeStatus: z.literal("done"),
            }),
          },
        },
      },
      async (req) => trip.finalizeTrip(req.params.id),
    );
  }
}
