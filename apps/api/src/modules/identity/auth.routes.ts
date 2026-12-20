import {
  AuthTokenResponse,
  JwksResponse,
  MeResponse,
  MeUpdateBody,
  OtpRequestBody,
  OtpRequestResponse,
  OtpVerifyBody,
  RefreshResponse,
  RevokeOthersResponse,
  SessionIdParams,
  SessionList,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import type { App } from "../../platform/http";
import { REFRESH_COOKIE } from "./auth.service";
import type { DriversService } from "./drivers.service";
import { createRequireUser, getAuthUser } from "./guards";
import { clearRefreshCookie, createCsrfGuard, requestContext, requestMeta, setRefreshCookie } from "./http-helpers";
import type { JwtKeyStore } from "./jwt-keys";
import { listActiveSessions } from "./sessions.repository";
import { findUserById, toPublicUser, updateDisplayName } from "./users.repository";

const EmptyBody = { 204: z.null() };

export function registerAuthRoutes(
  app: App,
  deps: AppDeps,
  services: { drivers: DriversService; jwtKeys: JwtKeyStore },
) {
  const auth = deps.auth;
  if (!auth) throw new Error("deps.auth не создан");
  const requireUser = createRequireUser(deps);
  const csrfGuard = createCsrfGuard(deps.config);

  // --- Публичные ключи для проверки подписи ---

  app.get(
    "/.well-known/jwks.json",
    {
      schema: {
        tags: ["auth"],
        summary: "Публичные ключи (JWKS) для проверки access-токенов",
        response: { 200: JwksResponse },
      },
    },
    async (_request, reply) => {
      reply.header("cache-control", "public, max-age=300");
      return services.jwtKeys.jwks();
    },
  );

  // --- Вход по телефону ---

  app.post(
    "/api/v1/auth/otp/request",
    {
      schema: {
        tags: ["auth"],
        summary: "Запросить SMS-код (ответ одинаков для новых и известных номеров)",
        body: OtpRequestBody,
        response: { 202: OtpRequestResponse },
      },
    },
    async (request, reply) => {
      const result = await auth.requestOtp(request.body.phone, requestMeta(request));
      return reply.status(202).send(result);
    },
  );

  app.post(
    "/api/v1/auth/otp/verify",
    {
      schema: {
        tags: ["auth"],
        summary: "Проверить код → access-токен в теле, refresh — в httpOnly-cookie",
        body: OtpVerifyBody,
        response: { 200: AuthTokenResponse },
      },
    },
    async (request, reply) => {
      const login = await auth.verifyOtp(request.body, requestContext(request, request.body.deviceName));
      setRefreshCookie(reply, deps.config, login.refreshToken, login.refreshExpiresAt, deps.clock.now());
      return login.response;
    },
  );

  app.post(
    "/api/v1/auth/refresh",
    {
      onRequest: [csrfGuard],
      schema: {
        tags: ["auth"],
        summary: "Обновить access-токен по refresh-cookie (ротация; повтор старого токена = кража)",
        response: { 200: RefreshResponse },
      },
    },
    async (request, reply) => {
      try {
        const out = await auth.refresh(request.cookies[REFRESH_COOKIE], requestMeta(request));
        if (out.refreshToken && out.refreshExpiresAt) {
          setRefreshCookie(reply, deps.config, out.refreshToken, out.refreshExpiresAt, deps.clock.now());
        }
        return out.response;
      } catch (err) {
        // Нерабочий cookie больше не нужен браузеру — стираем, чтобы не слать его снова
        if (err instanceof DomainError && err.statusCode === 401) clearRefreshCookie(reply, deps.config);
        throw err;
      }
    },
  );

  app.post(
    "/api/v1/auth/logout",
    {
      onRequest: [csrfGuard],
      schema: {
        tags: ["auth"],
        summary: "Выйти: отозвать сессию, sid — в denylist, cookie стереть",
        response: EmptyBody,
      },
    },
    async (request, reply) => {
      await auth.logout(request.cookies[REFRESH_COOKIE], requestMeta(request));
      clearRefreshCookie(reply, deps.config);
      return reply.status(204).send(null);
    },
  );

  // --- Текущий пользователь ---

  async function loadMe(userId: string) {
    const user = await findUserById(deps.sql, userId);
    if (!user) throw new DomainError("NOT_FOUND", "Пользователь не найден", 404);
    return {
      ...toPublicUser(user),
      status: user.status,
      createdAt: user.createdAt.toISOString(),
      driverProfile: await services.drivers.getProfileStatus(user.id),
    };
  }

  app.get(
    "/api/v1/me",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["me"],
        summary: "Текущий пользователь, его роли и статус профиля водителя",
        response: { 200: MeResponse },
      },
    },
    async (request) => loadMe(getAuthUser(request).id),
  );

  app.patch(
    "/api/v1/me",
    {
      preHandler: [requireUser],
      schema: { tags: ["me"], summary: "Изменить имя", body: MeUpdateBody, response: { 200: MeResponse } },
    },
    async (request) => {
      const actor = getAuthUser(request);
      await updateDisplayName(deps.sql, actor.id, request.body.displayName, deps.clock.now());
      return loadMe(actor.id);
    },
  );

  app.get(
    "/api/v1/me/sessions",
    {
      preHandler: [requireUser],
      schema: { tags: ["me"], summary: "Мои устройства: активные сессии", response: { 200: SessionList } },
    },
    async (request) => {
      const actor = getAuthUser(request);
      const rows = await listActiveSessions(deps.sql, actor.id, deps.clock.now());
      return {
        items: rows.map((s) => ({
          id: s.id,
          deviceName: s.deviceName,
          userAgent: s.userAgent,
          ip: s.ip,
          createdAt: s.createdAt.toISOString(),
          lastSeenAt: s.lastSeenAt.toISOString(),
          current: s.id === actor.sid,
        })),
      };
    },
  );

  app.delete(
    "/api/v1/me/sessions/:id",
    {
      preHandler: [requireUser],
      schema: { tags: ["me"], summary: "Выйти на одном устройстве", params: SessionIdParams, response: EmptyBody },
    },
    async (request, reply) => {
      await auth.revokeOwnSession(getAuthUser(request), request.params.id, requestMeta(request));
      return reply.status(204).send(null);
    },
  );

  app.post(
    "/api/v1/me/sessions/revoke-others",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["me"],
        summary: "Выйти на всех устройствах, кроме этого",
        response: { 200: RevokeOthersResponse },
      },
    },
    async (request) => ({ revoked: await auth.revokeOtherSessions(getAuthUser(request), requestMeta(request)) }),
  );
}
