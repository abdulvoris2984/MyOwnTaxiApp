import { ErrorEnvelope } from "@taxi/contracts";
import type { z } from "zod";
import { API_URL, refreshSession, signOutLocally } from "../auth/session";
import { useAuthStore } from "../stores/auth";
import { ApiError } from "./errors";

export { API_URL } from "../auth/session";
export { ApiError } from "./errors";

type RequestOptions<S extends z.ZodType> = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  schema: S;
  timeoutMs?: number;
  /** Внешний AbortSignal (от TanStack Query) для отмены устаревших запросов при быстром вводе */
  signal?: AbortSignal;
  /** Статусы, тело которых — нормальный ответ (например, 503 у /health/ready) */
  acceptStatus?: number[];
  /** Дополнительные HTTP-заголовки (например, Idempotency-Key для POST /orders) */
  headers?: Record<string, string>;
};

/** 401, после которого стоит обновить токен и повторить запрос один раз. */
const RETRYABLE_AUTH = new Set(["TOKEN_EXPIRED", "TOKEN_INVALID"]);

function authHeader(): Record<string, string> {
  const token = useAuthStore.getState().accessToken;
  return token ? { authorization: `Bearer ${token}` } : {};
}

function toApiError(res: Response, json: unknown, fallbackId: string): ApiError {
  const retryHeader = res.headers.get("retry-after");
  const retryAfterS = retryHeader ? Number(retryHeader) || undefined : undefined;
  const envelope = ErrorEnvelope.safeParse(json);
  if (envelope.success) {
    const { code, message, details } = envelope.data.error;
    return new ApiError(code, message, res.status, envelope.data.requestId, details, retryAfterS);
  }
  return new ApiError(
    "HTTP_ERROR",
    `HTTP ${res.status}`,
    res.status,
    res.headers.get("x-request-id") ?? fallbackId,
    undefined,
    retryAfterS,
  );
}

/**
 * Общий цикл «запрос → 401 → refresh → повтор один раз».
 * SESSION_REVOKED (выход на другом устройстве, блокировка) — сразу на экран входа, без попытки refresh.
 */
async function withAuthRetry(send: () => Promise<Response>, requestId: string): Promise<Response> {
  const hadToken = Boolean(useAuthStore.getState().accessToken);
  const res = await send();
  if (res.status !== 401 || !hadToken) return res;
  const json: unknown = await res
    .clone()
    .json()
    .catch(() => null);
  const code = ErrorEnvelope.safeParse(json).data?.error.code;
  if (code === "SESSION_REVOKED") {
    signOutLocally(code);
    return res;
  }
  if (!code || !RETRYABLE_AUTH.has(code)) return res;
  const refreshed = await refreshSession();
  if (!refreshed) {
    if (useAuthStore.getState().accessToken === null) return res;
    throw new ApiError("NETWORK_ERROR", "Не удалось обновить сессию", 0, requestId);
  }
  return send();
}

/**
 * Обёртка над fetch:
 * - свой x-request-id на каждый запрос (сквозная корреляция браузер ↔ сервер);
 * - Authorization: Bearer <access-токен из памяти вкладки>; на 401 TOKEN_EXPIRED — refresh и повтор (Фаза 4);
 * - отмена устаревших запросов (AbortController) + таймаут через AbortSignal.timeout;
 * - ошибки в едином конверте → ApiError (включая Retry-After для 429);
 * - ответ проверяется Zod-схемой из @taxi/contracts: если сервер нарушил контракт, узнаем сразу.
 */
export async function apiRequest<S extends z.ZodType>(path: string, opts: RequestOptions<S>): Promise<z.infer<S>> {
  const requestId = crypto.randomUUID();
  const send = () => {
    const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? 5_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    return fetch(`${API_URL}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        "x-request-id": requestId,
        ...authHeader(),
        ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal,
      credentials: "same-origin",
    });
  };

  let res: Response;
  try {
    res = await withAuthRetry(send, requestId);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // Если запрос отменил сам клиент (пришёл новый ввод), пробрасываем AbortError как есть для TanStack Query
    if (opts.signal?.aborted) throw err;
    const timedOut = err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new ApiError(
      timedOut ? "TIMEOUT" : "NETWORK_ERROR",
      timedOut ? "Сервер не ответил вовремя" : "Нет связи с сервером",
      0,
      requestId,
    );
  }

  const json: unknown = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok && !opts.acceptStatus?.includes(res.status)) throw toApiError(res, json, requestId);

  const parsed = opts.schema.safeParse(json);
  if (!parsed.success) {
    throw new ApiError(
      "CONTRACT_VIOLATION",
      "Ответ сервера не совпал с контрактом",
      res.status,
      res.headers.get("x-request-id") ?? requestId,
      parsed.error.issues,
    );
  }
  return parsed.data;
}

/** Скачать файл с авторизацией (документы водителя): Bearer нельзя передать в <img src>, поэтому — blob. */
export async function apiBlob(path: string): Promise<Blob> {
  const requestId = crypto.randomUUID();
  const res = await withAuthRetry(
    () =>
      fetch(`${API_URL}${path}`, {
        headers: { "x-request-id": requestId, ...authHeader() },
        credentials: "same-origin",
      }),
    requestId,
  );
  if (!res.ok) throw toApiError(res, await res.json().catch(() => null), requestId);
  return res.blob();
}

/**
 * Загрузка файла с прогрессом. fetch не сообщает о прогрессе ОТПРАВКИ, поэтому здесь XMLHttpRequest.
 * 401 TOKEN_EXPIRED → обновить токен и отправить ещё раз.
 */
export async function apiUpload<S extends z.ZodType>(
  path: string,
  form: FormData,
  schema: S,
  onProgress?: (fraction: number) => void,
): Promise<z.infer<S>> {
  const requestId = crypto.randomUUID();
  const sendOnce = () =>
    new Promise<{ status: number; json: unknown; retryAfter: string | null }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${API_URL}${path}`);
      xhr.setRequestHeader("x-request-id", requestId);
      for (const [k, v] of Object.entries(authHeader())) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress?.(e.loaded / e.total);
      };
      xhr.onload = () => {
        let json: unknown = null;
        try {
          json = JSON.parse(xhr.responseText);
        } catch {
          json = null;
        }
        resolve({ status: xhr.status, json, retryAfter: xhr.getResponseHeader("retry-after") });
      };
      xhr.onerror = () => reject(new ApiError("NETWORK_ERROR", "Нет связи с сервером", 0, requestId));
      xhr.send(form);
    });

  let out = await sendOnce();
  const code = ErrorEnvelope.safeParse(out.json).data?.error.code;
  if (out.status === 401 && code && RETRYABLE_AUTH.has(code) && (await refreshSession())) out = await sendOnce();
  if (out.status === 401 && code === "SESSION_REVOKED") signOutLocally(code);

  if (out.status < 200 || out.status >= 300) {
    const envelope = ErrorEnvelope.safeParse(out.json);
    if (envelope.success) {
      const e = envelope.data.error;
      throw new ApiError(
        e.code,
        e.message,
        out.status,
        envelope.data.requestId,
        e.details,
        Number(out.retryAfter) || undefined,
      );
    }
    throw new ApiError("HTTP_ERROR", `HTTP ${out.status}`, out.status, requestId);
  }
  return schema.parse(out.json);
}
