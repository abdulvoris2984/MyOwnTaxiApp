import { ErrorEnvelope } from "@taxi/contracts";
import type { z } from "zod";

export const API_URL: string = import.meta.env.VITE_API_URL ?? "http://127.0.0.1:3000";

/** Первый сидированный пассажир (Азиз Рахимов) — используется по умолчанию в dev-режиме до JWT (Фаза 4). */
export const DEFAULT_DEV_USER_ID = "019ac000-0000-7000-8000-000000000101";
const DEV_USER_STORAGE_KEY = "dev:userId";

/** Храним в sessionStorage (отдельно для каждой вкладки!), чтобы тестировать разных пассажиров рядом. */
export function getDevUserId(): string {
  try {
    return window.sessionStorage.getItem(DEV_USER_STORAGE_KEY) ?? DEFAULT_DEV_USER_ID;
  } catch {
    return DEFAULT_DEV_USER_ID;
  }
}

export function setDevUserId(userId: string): void {
  try {
    window.sessionStorage.setItem(DEV_USER_STORAGE_KEY, userId);
  } catch {
    // приватный режим без хранилища
  }
}

/** Ошибка API в удобной форме: код для логики, requestId — чтобы найти строку в логах сервера. */
export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly requestId: string,
    public readonly details?: unknown,
    public readonly retryAfterS?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type RequestOptions<S extends z.ZodType> = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  schema: S;
  timeoutMs?: number;
  /** Внешний AbortSignal (от TanStack Query) для отмены устаревших запросов при быстром вводе */
  signal?: AbortSignal;
  /** Переопределить X-Dev-User-Id для конкретного запроса */
  devUserId?: string;
  /** Статусы, тело которых — нормальный ответ (например, 503 у /health/ready) */
  acceptStatus?: number[];
};

/**
 * Обёртка над fetch:
 * - свой x-request-id на каждый запрос (сквозная корреляция браузер ↔ сервер);
 * - X-Dev-User-Id из sessionStorage текущей вкладки (временная аутентификация до Фазы 4);
 * - поддержка отмены устаревших запросов (AbortController) + таймаут через AbortSignal.timeout;
 * - ошибки в едином конверте → ApiError (включая Retry-After для 429);
 * - ответ проверяется Zod-схемой из @taxi/contracts: если сервер нарушил контракт, узнаем сразу.
 */
export async function apiRequest<S extends z.ZodType>(path: string, opts: RequestOptions<S>): Promise<z.infer<S>> {
  const requestId = crypto.randomUUID();
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 5_000);
  const combinedSignal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        "x-request-id": requestId,
        "x-dev-user-id": opts.devUserId ?? getDevUserId(),
        ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: combinedSignal,
    });
  } catch (err) {
    // Если запрос отменил сам клиент (пришёл новый ввод), пробрасываем AbortError как есть для TanStack Query
    if (opts.signal?.aborted) {
      throw err;
    }
    const timedOut = err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new ApiError(
      timedOut ? "TIMEOUT" : "NETWORK_ERROR",
      timedOut ? "Сервер не ответил вовремя" : "Нет связи с сервером",
      0,
      requestId,
    );
  }

  const serverRequestId = res.headers.get("x-request-id") ?? requestId;
  const retryHeader = res.headers.get("retry-after");
  const retryAfterS = retryHeader ? Number(retryHeader) || undefined : undefined;
  const json: unknown = res.status === 204 ? null : await res.json().catch(() => null);

  if (!res.ok && !opts.acceptStatus?.includes(res.status)) {
    const envelope = ErrorEnvelope.safeParse(json);
    if (envelope.success) {
      const { code, message, details } = envelope.data.error;
      throw new ApiError(code, message, res.status, envelope.data.requestId, details, retryAfterS);
    }
    throw new ApiError("HTTP_ERROR", `HTTP ${res.status}`, res.status, serverRequestId, undefined, retryAfterS);
  }

  const parsed = opts.schema.safeParse(json);
  if (!parsed.success) {
    throw new ApiError(
      "CONTRACT_VIOLATION",
      "Ответ сервера не совпал с контрактом",
      res.status,
      serverRequestId,
      parsed.error.issues,
    );
  }
  return parsed.data;
}
