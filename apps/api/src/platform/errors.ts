import type { ErrorEnvelope } from "@taxi/contracts";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import type { App } from "./http";

/**
 * Ожидаемая ошибка бизнес-логики: стабильный код + HTTP-статус 4xx.
 * Всё остальное (неожиданные исключения) превращается в 500 без подробностей для клиента.
 */
export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
    public readonly details?: unknown,
    public readonly headers?: Readonly<Record<string, string>>,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export function errorEnvelope(code: string, message: string, requestId: string, details?: unknown): ErrorEnvelope {
  return { error: { code, message, ...(details === undefined ? {} : { details }) }, requestId };
}

export function registerErrorHandling(app: App): void {
  app.setErrorHandler((err, request, reply) => {
    if (err instanceof DomainError) {
      if (err.headers) {
        for (const [name, value] of Object.entries(err.headers)) {
          reply.header(name, value);
        }
      }
      return reply.status(err.statusCode).send(errorEnvelope(err.code, err.message, request.id, err.details));
    }

    if (hasZodFastifySchemaValidationErrors(err)) {
      const details = err.validation.map((v) => ({ path: v.instancePath || "/", message: v.message }));
      return reply
        .status(400)
        .send(errorEnvelope("VALIDATION_FAILED", "Запрос не прошёл проверку", request.id, details));
    }

    // Ошибки самого Fastify с кодом 4xx (кривой JSON, слишком большое тело и т. п.)
    const e = (err ?? {}) as { statusCode?: unknown; message?: unknown };
    const status = typeof e.statusCode === "number" ? e.statusCode : 500;
    if (status < 500) {
      const message = typeof e.message === "string" ? e.message : "Некорректный запрос";
      return reply.status(status).send(errorEnvelope("VALIDATION_FAILED", message, request.id));
    }

    // Неожиданная ошибка: стек — в лог (с reqId), клиенту — только код и requestId
    request.log.error({ err }, "необработанная ошибка");
    return reply.status(500).send(errorEnvelope("INTERNAL_ERROR", "Внутренняя ошибка сервера", request.id));
  });

  app.setNotFoundHandler((request, reply) => {
    reply
      .status(404)
      .send(errorEnvelope("NOT_FOUND", `Маршрут ${request.method} ${request.url} не найден`, request.id));
  });
}
