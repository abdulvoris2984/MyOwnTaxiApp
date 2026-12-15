import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyBaseLogger } from "fastify";
import type { App } from "./http";

/**
 * Контекст запроса через AsyncLocalStorage: requestId и логгер запроса доступны
 * в любой функции глубоко в сервисе — без передачи параметром через все слои.
 */
type RequestStore = { reqId: string; log: FastifyBaseLogger };

const storage = new AsyncLocalStorage<RequestStore>();
let baseLogger: FastifyBaseLogger | null = null;

export function registerRequestContext(app: App): void {
  baseLogger = app.log;
  app.addHook("onRequest", (request, _reply, done) => {
    // run() оборачивает остаток жизненного цикла запроса: хендлер и все его await-ы видят этот store
    storage.run({ reqId: request.id, log: request.log }, done);
  });
}

/** requestId текущего запроса (или undefined вне запроса — например, в фоновой задаче). */
export function getRequestId(): string | undefined {
  return storage.getStore()?.reqId;
}

/** Логгер текущего запроса (с reqId в каждой строке) или общий логгер приложения. */
export function getLog(): FastifyBaseLogger {
  const log = storage.getStore()?.log ?? baseLogger;
  if (!log) throw new Error("Логгер ещё не инициализирован");
  return log;
}
