import type { AckResponse } from "@taxi/contracts";
import type { Redis } from "ioredis";
import type { z } from "zod";
import { DomainError } from "../../platform/errors";

const CMD_PROCESSING_TTL_MS = 30_000;
const CMD_RESULT_TTL_S = 300; // 5 минут

export function commandKey(userId: string, commandId: string): string {
  return `rt:cmd:${userId}:${commandId}`;
}

export type CommandContext = {
  userId: string;
  sessionId: string;
  socketId: string;
  instanceId: string;
};

/**
 * Идемпотентный исполнитель клиентских команд по WebSocket:
 *   SET rt:cmd:{userId}:{commandId} "processing" NX PX 30000
 *   - Захватили → выполняем обработчик, сохраняем JSON ответа с TTL 5 мин и возвращаем ack.
 *   - Ключ уже есть → если готов результат, отдаём его же без повторного выполнения; если "processing" → IN_PROGRESS.
 */
export async function executeIdempotentCommand<TSchema extends z.ZodType<{ commandId: string }>>(deps: {
  redis: Redis;
  schema: TSchema;
  rawPayload: unknown;
  ctx: CommandContext;
  ackDelayMs?: number;
  handler: (payload: z.infer<TSchema>, ctx: CommandContext) => Promise<Record<string, unknown>>;
}): Promise<{ ack: AckResponse; deduplicated: boolean }> {
  const parsed = deps.schema.safeParse(deps.rawPayload);
  if (!parsed.success) {
    return {
      deduplicated: false,
      ack: {
        ok: false,
        error: {
          code: "VALIDATION_FAILED",
          message: parsed.error.issues[0]?.message ?? "Неверный формат команды",
        },
      },
    };
  }

  const key = commandKey(deps.ctx.userId, parsed.data.commandId);
  const acquired = await deps.redis.set(key, "processing", "PX", CMD_PROCESSING_TTL_MS, "NX");

  if (acquired !== "OK") {
    const existing = await deps.redis.get(key);
    if (!existing || existing === "processing") {
      return {
        deduplicated: true,
        ack: {
          ok: false,
          error: { code: "IN_PROGRESS", message: "Команда уже выполняется, повторите чуть позже" },
        },
      };
    }
    try {
      return { deduplicated: true, ack: JSON.parse(existing) as AckResponse };
    } catch {
      return {
        deduplicated: true,
        ack: { ok: false, error: { code: "INTERNAL_ERROR", message: "Повреждённый кэш команды" } },
      };
    }
  }

  let ack: AckResponse;
  try {
    const result = await deps.handler(parsed.data, deps.ctx);
    ack = { ok: true, result };
  } catch (err) {
    if (err instanceof DomainError) {
      ack = { ok: false, error: { code: err.code, message: err.message } };
    } else {
      ack = { ok: false, error: { code: "INTERNAL_ERROR", message: "Внутренняя ошибка выполнения команды" } };
    }
  }

  await deps.redis.set(key, JSON.stringify(ack), "EX", CMD_RESULT_TTL_S);

  if (deps.ackDelayMs && deps.ackDelayMs > 0) {
    await new Promise((r) => setTimeout(r, deps.ackDelayMs));
  }

  return { ack, deduplicated: false };
}
