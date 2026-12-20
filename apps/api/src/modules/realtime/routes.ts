import {
  AdminNoticeBody,
  AdminNoticeResponse,
  AdminRealtimeStatsResponse,
  NotificationIdParams,
  NotificationsListQuery,
  NotificationsListResponse,
  NotificationsReadAllBody,
  RealtimeSnapshotQuery,
  RealtimeSnapshotResponse,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import type { App } from "../../platform/http";
import { createRequireFreshRole, createRequireUser, getAuthUser } from "../identity";
import { countUnreadNotifications, decodeNotifCursor, listNotifications } from "./notifications.repository";
import type { RealtimeService } from "./realtime.service";

export function registerRealtimeRoutes(app: App, deps: AppDeps, realtime: RealtimeService): void {
  const requireUser = createRequireUser(deps);
  const requireAdmin = createRequireFreshRole(deps, "admin");

  app.get(
    "/api/v1/me/realtime/snapshot",
    {
      preHandler: requireUser,
      schema: {
        tags: ["realtime"],
        summary: "Снимок состояния для пересинхронизации WebSocket (сначала seq, потом данные)",
        querystring: RealtimeSnapshotQuery,
        response: { 200: RealtimeSnapshotResponse },
      },
    },
    async (req) => {
      const user = getAuthUser(req);
      if (!user.roles.includes(req.query.ns)) {
        throw new DomainError("FORBIDDEN", `Нет доступа к каналу /${req.query.ns}`, 403);
      }
      return realtime.getSnapshot(user.id, req.query.ns);
    },
  );

  app.get(
    "/api/v1/me/notifications",
    {
      preHandler: requireUser,
      schema: {
        tags: ["realtime"],
        summary: "Лента долговременных уведомлений пользователя (PostgreSQL)",
        querystring: NotificationsListQuery,
        response: { 200: NotificationsListResponse },
      },
    },
    async (req) => {
      const user = getAuthUser(req);
      const cursor = decodeNotifCursor(req.query.cursor);
      if (req.query.cursor && !cursor) {
        throw new DomainError("VALIDATION_FAILED", "Неверный курсор пагинации", 400);
      }
      const [page, unreadCount] = await Promise.all([
        listNotifications(deps.sql, {
          userId: user.id,
          ns: req.query.ns,
          cursor,
          limit: req.query.limit,
        }),
        countUnreadNotifications(deps.sql, user.id, req.query.ns),
      ]);
      return { items: page.items, unreadCount, nextCursor: page.nextCursor };
    },
  );

  app.post(
    "/api/v1/me/notifications/:id/read",
    {
      preHandler: requireUser,
      schema: {
        tags: ["realtime"],
        summary: "Отметить уведомление прочитанным",
        params: NotificationIdParams,
        response: { 204: z.undefined() },
      },
    },
    async (req, reply) => {
      const user = getAuthUser(req);
      const ok = await realtime.markRead(user.id, req.params.id);
      if (!ok) throw new DomainError("NOT_FOUND", "Уведомление не найдено", 404);
      return reply.code(204).send();
    },
  );

  app.post(
    "/api/v1/me/notifications/read-all",
    {
      preHandler: requireUser,
      schema: {
        tags: ["realtime"],
        summary: "Отметить все уведомления в канале прочитанными",
        body: NotificationsReadAllBody,
        response: { 204: z.undefined() },
      },
    },
    async (req, reply) => {
      const user = getAuthUser(req);
      await realtime.markAllRead(user.id, req.body.ns);
      return reply.code(204).send();
    },
  );

  app.post(
    "/api/v1/admin/realtime/notice",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["admin", "realtime"],
        summary: "Рассылка системного уведомления пассажирам / водителям / всем",
        body: AdminNoticeBody,
        response: { 201: AdminNoticeResponse },
      },
    },
    async (req, reply) => {
      const admin = getAuthUser(req);
      const res = await realtime.sendAdminNotice(admin.id, req.body);
      return reply.code(201).send(res);
    },
  );

  app.get(
    "/api/v1/admin/realtime/stats",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["admin", "realtime"],
        summary: "Статистика подключений по инстансам API и список пользователей онлайн",
        response: { 200: AdminRealtimeStatsResponse },
      },
    },
    async () => realtime.getAdminStats(),
  );
}
