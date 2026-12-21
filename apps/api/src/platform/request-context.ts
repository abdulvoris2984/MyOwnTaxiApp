import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { App } from "./http";

/**
 * Контекст запроса через AsyncLocalStorage: requestId, W3C traceId и логгер запроса
 * доступны в любой функции глубоко в сервисе — без передачи параметром через все слои.
 */
type RequestStore = { reqId: string; traceId: string; traceparent: string; log: FastifyBaseLogger };

const storage = new AsyncLocalStorage<RequestStore>();
let baseLogger: FastifyBaseLogger | null = null;

// W3C Trace Context: 00-<32 hex traceId>-<16 hex spanId>-<2 hex flags>
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export function parseOrCreateTraceparent(header: string | undefined): { traceId: string; traceparent: string } {
  const m = typeof header === "string" ? TRACEPARENT_RE.exec(header.trim().toLowerCase()) : null;
  const traceId = m?.[1] && !/^0+$/.test(m[1]) ? m[1] : randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  const flags = m?.[3] ?? "01";
  return { traceId, traceparent: `00-${traceId}-${spanId}-${flags}` };
}

export function registerRequestContext(app: App): void {
  baseLogger = app.log;
  app.addHook("onRequest", (request, reply, done) => {
    const rawTp = typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined;
    const { traceId, traceparent } = parseOrCreateTraceparent(rawTp);
    reply.header("x-trace-id", traceId);
    reply.header("traceparent", traceparent);
    const childLog = request.log.child({ traceId });
    storage.run({ reqId: request.id, traceId, traceparent, log: childLog }, done);
  });
}

/** requestId текущего запроса (или undefined вне запроса — например, в фоновой задаче). */
export function getRequestId(): string | undefined {
  return storage.getStore()?.reqId;
}

/** W3C traceId текущего запроса (32 hex символа). */
export function getTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}

/** W3C traceparent текущего запроса для прокидывания в outbox / BullMQ / WS. */
export function getTraceparent(): string | undefined {
  return storage.getStore()?.traceparent;
}

/** Логгер текущего запроса (с reqId и traceId в каждой строке) или общий логгер приложения. */
export function getLog(): FastifyBaseLogger {
  const log = storage.getStore()?.log ?? baseLogger;
  if (!log) throw new Error("Логгер ещё не инициализирован");
  return log;
}
