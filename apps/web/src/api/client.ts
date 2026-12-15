import { ErrorEnvelope } from "@taxi/contracts";
import type { z } from "zod";

export const API_URL: string = import.meta.env.VITE_API_URL ?? "http://127.0.0.1:3000";

/** Ошибка API в удобной форме: код для логики, requestId — чтобы найти строку в логах сервера. */
export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly requestId: string,
    public readonly details?: unknown,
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
  /** Статусы, тело которых — нормальный ответ (например, 503 у /health/ready) */
  acceptStatus?: number[];
};

/**
 * Обёртка над fetch:
 * - свой x-request-id на каждый запрос (сквозная корреляция браузер ↔ сервер);
 * - таймаут через AbortSignal.timeout;
 * - ошибки в едином конверте → ApiError;
 * - ответ проверяется Zod-схемой из @taxi/contracts: если сервер нарушил контракт, узнаем сразу.
 */
export async function apiRequest<S extends z.ZodType>(path: string, opts: RequestOptions<S>): Promise<z.infer<S>> {
  const requestId = crypto.randomUUID();
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        "x-request-id": requestId,
        ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000),
    });
  } catch (err) {
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    throw new ApiError(
      timedOut ? "TIMEOUT" : "NETWORK_ERROR",
      timedOut ? "Сервер не ответил вовремя" : "Нет связи с сервером",
      0,
      requestId,
    );
  }

  const serverRequestId = res.headers.get("x-request-id") ?? requestId;
  const json: unknown = await res.json().catch(() => null);

  if (!res.ok && !opts.acceptStatus?.includes(res.status)) {
    const envelope = ErrorEnvelope.safeParse(json);
    if (envelope.success) {
      const { code, message, details } = envelope.data.error;
      throw new ApiError(code, message, res.status, envelope.data.requestId, details);
    }
    throw new ApiError("HTTP_ERROR", `HTTP ${res.status}`, res.status, serverRequestId);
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
