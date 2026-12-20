import { resolve } from "node:path";
import { z } from "zod";

/** Корень репозитория (apps/api/src/platform → ../../../..): от него считаются пути к ключам и загрузкам. */
export const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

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
  /** Папка с приватными ключами подписи JWT: <kid>.pem (Ed25519, PKCS#8). Создаются npm run jwt:keys (Фаза 4) */
  JWT_KEYS_DIR: z.string().min(1).default("infra/secrets/jwt"),
  /** Каким ключом подписывать новые токены; по умолчанию — самым новым (kid сортируется как дата) */
  JWT_ACTIVE_KID: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  /** Время жизни access-токена, с (по умолчанию 15 мин; для проверки обновления можно поставить 30) */
  JWT_ACCESS_TTL_S: z.coerce.number().int().min(10).max(3600).default(900),
  /** Окно терпимости: повтор уже погашенного refresh в течение N секунд — гонка вкладок, а не кража */
  AUTH_REFRESH_GRACE_S: z.coerce.number().int().min(0).max(60).default(10),
  /** Флаг Secure у refresh-cookie. Браузеры считают http://localhost безопасным контекстом, поэтому true работает и локально */
  AUTH_COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  /** Белый список заголовка Origin для refresh/logout (через запятую; * — любой поддомен) */
  AUTH_ALLOWED_ORIGINS: z
    .string()
    .default("http://localhost:5173,http://*.localhost:5173")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  /** Серверный секрет («перец») для HMAC кодов OTP и номеров водительских удостоверений */
  AUTH_PEPPER: z.string().min(32, "Минимум 32 символа").optional(),
  /** Фиксированный код OTP для ручных проверок и автотестов. В production запрещён (fail fast) */
  DEV_OTP_FIXED: z
    .string()
    .regex(/^\d{6}$/, "Ровно 6 цифр")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  /** Глобальный бюджет «SMS в минуту» — защита кошелька от SMS pumping */
  SMS_GLOBAL_PER_MIN: z.coerce.number().int().min(1).max(100_000).default(60),
  /** Куда складывать загруженные документы водителей (вне git) */
  UPLOADS_DIR: z.string().min(1).default("uploads"),
  /** Реалтайм-транспорт Socket.IO (Фаза 5) */
  REALTIME_PING_INTERVAL_MS: z.coerce.number().int().min(1000).max(60_000).default(25_000),
  REALTIME_PING_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(20_000),
  REALTIME_MAX_PAYLOAD_BYTES: z.coerce.number().int().min(1024).max(1_048_576).default(16_384),
  REALTIME_PRESENCE_GRACE_MS: z.coerce.number().int().min(500).max(300_000).default(45_000),
  REALTIME_REDIS_ADAPTER: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
});

/** Пепер для dev/test, если AUTH_PEPPER не задан. В production такой «секрет» не принимается. */
const DEV_PEPPER = "dev-only-pepper-do-not-use-in-production-0000";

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
  auth: {
    keysDir: string;
    activeKid: string | null;
    accessTtlS: number;
    refreshGraceS: number;
    cookieSecure: boolean;
    allowedOrigins: string[];
    pepper: string;
    devOtpFixed: string | null;
    smsGlobalPerMin: number;
  };
  uploadsDir: string;
  realtime: {
    pingIntervalMs: number;
    pingTimeoutMs: number;
    maxPayloadBytes: number;
    presenceGraceMs: number;
    redisAdapter: boolean;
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
  // Опасные для production настройки: проверяем отдельно, чтобы сообщение было понятным
  if (e.APP_ENV === "production") {
    const issues: string[] = [];
    if (e.DEV_OTP_FIXED) issues.push("DEV_OTP_FIXED: в production фиксированный код входа запрещён");
    if (!e.AUTH_PEPPER) issues.push("AUTH_PEPPER: не задана (в production обязателен свой секрет)");
    if (issues.length > 0) throw new ConfigError(issues);
  }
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
    auth: {
      keysDir: resolve(REPO_ROOT, e.JWT_KEYS_DIR),
      activeKid: e.JWT_ACTIVE_KID ?? null,
      accessTtlS: e.JWT_ACCESS_TTL_S,
      refreshGraceS: e.AUTH_REFRESH_GRACE_S,
      cookieSecure: e.AUTH_COOKIE_SECURE,
      allowedOrigins: e.AUTH_ALLOWED_ORIGINS,
      pepper: e.AUTH_PEPPER ?? DEV_PEPPER,
      devOtpFixed: e.DEV_OTP_FIXED ?? null,
      smsGlobalPerMin: e.SMS_GLOBAL_PER_MIN,
    },
    uploadsDir: resolve(REPO_ROOT, e.UPLOADS_DIR),
    realtime: {
      pingIntervalMs: e.REALTIME_PING_INTERVAL_MS,
      pingTimeoutMs: e.REALTIME_PING_TIMEOUT_MS,
      maxPayloadBytes: e.REALTIME_MAX_PAYLOAD_BYTES,
      presenceGraceMs: e.REALTIME_PRESENCE_GRACE_MS,
      redisAdapter: e.REALTIME_REDIS_ADAPTER,
    },
  };
}
