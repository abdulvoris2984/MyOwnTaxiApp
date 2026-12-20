import type { FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "../../platform/config";
import { DomainError } from "../../platform/errors";
import { REFRESH_COOKIE, REFRESH_COOKIE_PATH, type RequestContext } from "./auth.service";
import type { RequestMeta } from "./auth-events";

export function requestMeta(request: FastifyRequest): RequestMeta {
  const ua = request.headers["user-agent"];
  return { ip: request.ip || null, userAgent: typeof ua === "string" ? ua : null };
}

function browserName(ua: string | null): string {
  if (!ua) return "Неизвестное устройство";
  if (/Edg\//.test(ua)) return "Edge";
  if (/OPR\//.test(ua)) return "Opera";
  if (/YaBrowser\//.test(ua)) return "Яндекс Браузер";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Chrome\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  if (/^curl\//.test(ua)) return "curl";
  return "Браузер";
}

/** Подпись для «Мои устройства»: «Chrome · driver.localhost». Хост показывает, в какой роли открыта вкладка. */
export function requestContext(request: FastifyRequest, deviceName?: string): RequestContext {
  const meta = requestMeta(request);
  const host = request.hostname?.split(":")[0] ?? "";
  return { ...meta, deviceName: deviceName ?? `${browserName(meta.userAgent)}${host ? ` · ${host}` : ""}` };
}

export function setRefreshCookie(
  reply: FastifyReply,
  config: Pick<Config, "auth">,
  token: string,
  expiresAt: Date,
  now: Date,
): void {
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true, // недоступен JavaScript — XSS не украдёт refresh
    secure: config.auth.cookieSecure, // только HTTPS (localhost браузеры считают безопасным контекстом)
    sameSite: "strict", // не уходит с запросами, начатыми на чужом сайте (CSRF)
    path: REFRESH_COOKIE_PATH, // отправляется только на /api/v1/auth/*
    maxAge: Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000)),
  });
}

export function clearRefreshCookie(reply: FastifyReply, config: Pick<Config, "auth">): void {
  reply.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: config.auth.cookieSecure,
    sameSite: "strict",
    path: REFRESH_COOKIE_PATH,
  });
}

function originPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9-]+");
  return new RegExp(`^${escaped}$`, "i");
}

export function isOriginAllowed(origin: string, allowed: readonly string[]): boolean {
  return allowed.some((pattern) => originPatternToRegExp(pattern).test(origin));
}

/**
 * Защита cookie-эндпоинтов (refresh, logout) от CSRF — вдобавок к SameSite=Strict:
 * 1) только Content-Type: application/json — HTML-форма с чужого сайта так не умеет, а fetch вызовет preflight;
 * 2) если браузер прислал Origin — он должен быть из белого списка. Без Origin (curl, тесты) пропускаем.
 * Хук onRequest: срабатывает до разбора тела.
 */
export function createCsrfGuard(config: Pick<Config, "auth">) {
  return async function csrfGuard(request: FastifyRequest): Promise<void> {
    const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      throw new DomainError("UNSUPPORTED_MEDIA_TYPE", "Нужен заголовок Content-Type: application/json", 415);
    }
    const origin = request.headers.origin;
    if (typeof origin === "string" && !isOriginAllowed(origin, config.auth.allowedOrigins)) {
      throw new DomainError("FORBIDDEN", "Запрос с этого сайта не разрешён", 403);
    }
  };
}
