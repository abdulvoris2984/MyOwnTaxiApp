import type { DevUser } from "@taxi/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import type { App } from "../../platform/http";
import { findUserById } from "./users.repository";

declare module "fastify" {
  interface FastifyRequest {
    user: DevUser | null;
  }
}

const UuidHeader = z.uuid();

/**
 * Временная dev-аутентификация для Фаз 2–3: заголовок X-Dev-User-Id → request.user.
 * В Фазе 4 заменится на проверку JWT, а код сервисов и маршрутов останется прежним.
 */
export function registerDevAuth(app: App): void {
  app.decorateRequest("user", null);
}

export function createRequireUser(deps: Pick<AppDeps, "config" | "sql">) {
  return async function requireUser(request: FastifyRequest): Promise<void> {
    if (deps.config.appEnv === "production") {
      throw new DomainError("UNAUTHORIZED", "Заголовок X-Dev-User-Id отключён в production", 401);
    }

    const raw = request.headers["x-dev-user-id"];
    const header = Array.isArray(raw) ? raw[0] : raw;
    const parsed = UuidHeader.safeParse(header);
    if (!parsed.success) {
      throw new DomainError("UNAUTHORIZED", "Требуется заголовок X-Dev-User-Id с UUID пользователя", 401);
    }

    const user = await findUserById(deps.sql, parsed.data);
    if (!user) {
      throw new DomainError("UNAUTHORIZED", "Пользователь не найден", 401);
    }

    request.user = user;
  };
}

export function getAuthUser(request: FastifyRequest): DevUser {
  if (!request.user) {
    throw new DomainError("UNAUTHORIZED", "Требуется аутентификация", 401);
  }
  return request.user;
}
