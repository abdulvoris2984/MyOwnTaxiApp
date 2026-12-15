import { type Logger, pino } from "pino";
import type { Config } from "./config";

/**
 * Структурные логи: каждая строка — JSON-объект с полями (time, level, msg, reqId, instanceId…),
 * поэтому их можно фильтровать и искать. В development — человекочитаемый вывод через pino-pretty.
 * redact вырезает секреты, даже если их по ошибке передали в лог.
 */
export function createLogger(config: Pick<Config, "appEnv" | "logLevel" | "instanceId">): Logger {
  return pino({
    level: config.logLevel,
    base: { instanceId: config.instanceId },
    redact: {
      paths: ["req.headers.authorization", "req.headers.cookie", "*.password", "*.token", "*.otp", "*.DATABASE_URL"],
      censor: "[скрыто]",
    },
    transport:
      config.appEnv === "development"
        ? { target: "pino-pretty", options: { translateTime: "HH:MM:ss.l", ignore: "pid,hostname" } }
        : undefined,
  });
}
