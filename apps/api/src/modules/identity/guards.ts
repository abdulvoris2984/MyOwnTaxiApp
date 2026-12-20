import type { UserRole } from "@taxi/contracts";
import type { FastifyRequest } from "fastify";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import type { App } from "../../platform/http";
import type { AuthUser } from "./access-token";
import type { AuthService } from "./auth.service";
import { hasPermission, type Permission } from "./permissions";
import { findUserById } from "./users.repository";

declare module "fastify" {
  interface FastifyRequest {
    /** Кто делает запрос. Заполняет requireUser после проверки Bearer-токена; иначе null. */
    user: AuthUser | null;
  }
}

/** Объявить request.user (вызывается один раз при сборке приложения). */
export function registerAuth(app: App): void {
  app.decorateRequest("user", null);
}

function authService(deps: Pick<AppDeps, "auth">): AuthService {
  if (!deps.auth) throw new Error("AuthService не создан — buildApp должен положить его в deps.auth");
  return deps.auth;
}

function readBearer(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (!header) throw new DomainError("TOKEN_MISSING", "Требуется вход: нет заголовка Authorization", 401);
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match?.[1]) throw new DomainError("TOKEN_INVALID", "Ожидается заголовок Authorization: Bearer <токен>", 401);
  return match[1];
}

/**
 * Аутентификация (preHandler): Bearer → проверка подписи и claims → denylist → request.user.
 * Сервисы по-прежнему видят только request.user (до Фазы 4 его заполнял dev-заголовок X-Dev-User-Id).
 */
export function createRequireUser(deps: Pick<AppDeps, "auth">) {
  return async function requireUser(request: FastifyRequest): Promise<void> {
    if (request.user) return;
    request.user = await authService(deps).authenticate(readBearer(request));
  };
}

/** Функциональная авторизация по роли из токена. */
export function createRequireRole(deps: Pick<AppDeps, "auth">, role: UserRole) {
  const requireUser = createRequireUser(deps);
  return async function requireRole(request: FastifyRequest): Promise<void> {
    await requireUser(request);
    if (!request.user?.roles.includes(role)) {
      throw new DomainError("FORBIDDEN", "Недостаточно прав для этого действия", 403);
    }
  };
}

export function createRequirePermission(deps: Pick<AppDeps, "auth">, permission: Permission) {
  const requireUser = createRequireUser(deps);
  return async function requirePermission(request: FastifyRequest): Promise<void> {
    await requireUser(request);
    if (!request.user || !hasPermission(request.user.roles, permission)) {
      throw new DomainError("FORBIDDEN", `Нужно право ${permission}`, 403);
    }
  };
}

/**
 * Для чувствительных операций роль перепроверяется в БД: у пользователя могли отнять роль
 * или заблокировать его, а в ещё живом access-токене (до 15 мин) старые данные.
 */
export function createRequireFreshRole(deps: Pick<AppDeps, "auth" | "sql">, role: UserRole) {
  const requireRole = createRequireRole(deps, role);
  return async function requireFreshRole(request: FastifyRequest): Promise<void> {
    await requireRole(request);
    const fresh = request.user ? await findUserById(deps.sql, request.user.id) : null;
    if (fresh?.status !== "active" || !fresh.roles.includes(role)) {
      throw new DomainError("FORBIDDEN", "Недостаточно прав для этого действия", 403);
    }
    if (request.user) request.user = { ...request.user, roles: fresh.roles };
  };
}

export function getAuthUser(request: FastifyRequest): AuthUser {
  if (!request.user) throw new DomainError("TOKEN_MISSING", "Требуется вход", 401);
  return request.user;
}
