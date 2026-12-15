import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config";

const validEnv = {
  APP_ENV: "development",
  HTTP_PORT: "3000",
  DATABASE_URL: "postgres://taxi:secret@localhost:5432/taxi?sslmode=disable",
  REDIS_URL: "redis://localhost:6379/0",
  CORS_ORIGINS: "http://localhost:5173, http://127.0.0.1:5173",
};

describe("loadConfig", () => {
  it("разбирает корректное окружение и подставляет значения по умолчанию", () => {
    const config = loadConfig(validEnv);
    expect(config.http).toEqual({ host: "127.0.0.1", port: 3000 });
    expect(config.instanceId).toBe("api-1");
    expect(config.db.poolMax).toBe(10);
    expect(config.corsOrigins).toEqual(["http://localhost:5173", "http://127.0.0.1:5173"]);
    expect(config.gitSha).toBeNull();
  });

  it("fail fast: перечисляет ВСЕ проблемы сразу, а не первую", () => {
    const { DATABASE_URL: _db, REDIS_URL: _redis, ...rest } = validEnv;
    try {
      loadConfig({ ...rest, HTTP_PORT: "не-число" });
      expect.unreachable("должна быть ошибка конфигурации");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const issues = (err as ConfigError).issues.join("\n");
      expect(issues).toContain("DATABASE_URL: не задана");
      expect(issues).toContain("REDIS_URL: не задана");
      expect(issues).toContain("HTTP_PORT");
    }
  });

  it("отклоняет строку подключения не той базы", () => {
    expect(() => loadConfig({ ...validEnv, DATABASE_URL: "mysql://localhost/x" })).toThrow(ConfigError);
  });
});
