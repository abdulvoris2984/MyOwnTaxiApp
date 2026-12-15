import { z } from "zod";

/**
 * Конфигурация по принципу 12-factor: всё берётся из переменных окружения
 * и проверяется Zod-схемой при старте. Ошибка → процесс не запускается (fail fast)
 * и сразу печатает список ВСЕХ проблем, а не первую попавшуюся.
 */
const ConfigSchema = z.object({
  APP_ENV: z.enum(["development", "test", "production"]).default("development"),
  INSTANCE_ID: z.string().min(1).default("api-1"),
  HTTP_HOST: z.string().min(1).default("127.0.0.1"),
  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:5173")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/, error: "Нужна строка вида postgres://user:pass@host:5432/db" }),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(5000),
  REDIS_URL: z.url({ protocol: /^rediss?$/, error: "Нужна строка вида redis://host:6379/0" }),
  GIT_SHA: z.string().optional(),
  /** Где nginx раздаёт свои тайлы, шрифты, иконки и стили (Фаза 1) */
  TILES_BASE_URL: z.url().default("http://localhost:8081"),
  /** Код зоны обслуживания, под которую собран архив тайлов: <код>.pmtiles */
  SERVICE_AREA: z
    .string()
    .regex(/^[a-z0-9_]+$/, "Только латиница в нижнем регистре, цифры и _")
    .default("tas"),
  /** Основной геокодер Photon (Фаза 2) */
  PHOTON_URL: z.url().default("http://127.0.0.1:2322"),
  /** Запасной геокодер Nominatim (опционально; пустая строка — отключён) */
  NOMINATIM_URL: z
    .string()
    .optional()
    .transform((v) => {
      const trimmed = v?.trim();
      return trimmed ? trimmed : null;
    })
    .pipe(z.url().nullable()),
  /** Обязательный идентифицирующий User-Agent при обращениях к геокодерам OSM */
  GEOCODING_USER_AGENT: z.string().min(1).default("YandexClone-Dev/0.1 (local educational project)"),
  /** Таймаут основного геокодера, мс (бюджет: основной ~1500 мс + запасной ~500 мс ≤ 2 с) */
  GEOCODING_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(1500),
  /** Дорожный роутер OSRM (Фаза 3) */
  OSRM_URL: z.url().default("http://127.0.0.1:5000"),
  /** Таймаут запроса /route и /nearest к OSRM, мс (у /table — ×1.5) */
  OSRM_TIMEOUT_MS: z.coerce.number().int().min(100).max(15_000).default(2000),
  /** Версия дорожного графа для ключей кэша Redis (route:v<версия>:…) */
  OSRM_GRAPH_VERSION: z.string().min(1).default("2026-12-15"),
});

export type Config = {
  appEnv: "development" | "test" | "production";
  instanceId: string;
  http: { host: string; port: number };
  logLevel: z.infer<typeof ConfigSchema>["LOG_LEVEL"];
  corsOrigins: string[];
  db: { url: string; poolMax: number; statementTimeoutMs: number };
  redisUrl: string;
  gitSha: string | null;
  tilesBaseUrl: string;
  serviceArea: string;
  geocoding: {
    photonUrl: string;
    nominatimUrl: string | null;
    userAgent: string;
    timeoutMs: number;
  };
  osrm: {
    baseUrl: string;
    timeoutMs: number;
    graphVersion: string;
  };
};

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Неверная конфигурация окружения:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const name = issue.path.join(".") || "(env)";
      const reason = issue.code === "invalid_type" && env[name] === undefined ? "не задана" : issue.message;
      return `${name}: ${reason}`;
    });
    throw new ConfigError(issues);
  }
  const e = parsed.data;
  return {
    appEnv: e.APP_ENV,
    instanceId: e.INSTANCE_ID,
    http: { host: e.HTTP_HOST, port: e.HTTP_PORT },
    logLevel: e.LOG_LEVEL,
    corsOrigins: e.CORS_ORIGINS,
    db: { url: e.DATABASE_URL, poolMax: e.DATABASE_POOL_MAX, statementTimeoutMs: e.DATABASE_STATEMENT_TIMEOUT_MS },
    redisUrl: e.REDIS_URL,
    gitSha: e.GIT_SHA ?? null,
    tilesBaseUrl: e.TILES_BASE_URL.replace(/\/$/, ""),
    serviceArea: e.SERVICE_AREA,
    geocoding: {
      photonUrl: e.PHOTON_URL.replace(/\/$/, ""),
      nominatimUrl: e.NOMINATIM_URL ? e.NOMINATIM_URL.replace(/\/$/, "") : null,
      userAgent: e.GEOCODING_USER_AGENT,
      timeoutMs: e.GEOCODING_TIMEOUT_MS,
    },
    osrm: {
      baseUrl: e.OSRM_URL.replace(/\/$/, ""),
      timeoutMs: e.OSRM_TIMEOUT_MS,
      graphVersion: e.OSRM_GRAPH_VERSION,
    },
  };
}
