import pkg from "../package.json" with { type: "json" };
import { buildApp } from "./app";
import { DriversService, LocalFileStorage, startIdentityJobs } from "./modules/identity";
import { recordStart, recordStop } from "./platform/boot-log";
import { systemClock } from "./platform/clock";
import { type Config, ConfigError, loadConfig } from "./platform/config";
import { createDb, waitForDb } from "./platform/db";
import { startEventLoopMonitor } from "./platform/event-loop";
import { startHeartbeat } from "./platform/heartbeat";
import { newId } from "./platform/ids";
import { createLogger } from "./platform/logger";
import { createRedis, waitForRedis } from "./platform/redis";
import { ShutdownManager } from "./platform/shutdown";

/**
 * Точка входа. Порядок важен:
 * конфиг → логгер → менеджер остановки → база и Redis (с ожиданием) → журнал запуска
 * → heartbeat → HTTP-сервер. Каждый ресурс сразу регистрирует свой шаг остановки.
 */
async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const log = createLogger(config);
  const clock = systemClock;
  const startedAt = clock.now();
  const shutdown = new ShutdownManager(log);

  process.on("SIGINT", () => void shutdown.shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown.shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    log.fatal({ err: reason }, "unhandledRejection — процесс в неизвестном состоянии");
    void shutdown.shutdown("fatal: unhandledRejection", 1);
  });
  process.on("uncaughtException", (err) => {
    log.fatal({ err }, "uncaughtException — процесс в неизвестном состоянии");
    void shutdown.shutdown("fatal: uncaughtException", 1);
  });

  // Регистрируемые первыми закрываются последними: база и Redis нужны остальным шагам до самого конца
  const sql = createDb(config);
  shutdown.register("postgres", () => sql.end({ timeout: 5 }));
  const redis = createRedis(config, log);
  shutdown.register("redis", async () => {
    await redis.quit().catch(() => redis.disconnect());
  });

  await waitForDb(sql, log);
  await waitForRedis(redis);

  const bootId = newId();
  await recordStart(sql, { id: bootId, instanceId: config.instanceId, version: pkg.version, gitSha: config.gitSha });
  shutdown.register("boot-log", (reason) => recordStop(sql, bootId, reason));

  const eventLoop = startEventLoopMonitor();
  shutdown.register("event-loop-monitor", () => eventLoop.stop());

  const heartbeat = startHeartbeat({ redis, log, clock, instanceId: config.instanceId, version: pkg.version });
  shutdown.register("heartbeat", () => heartbeat.stop());

  const drivers = new DriversService({ sql, clock, log, config }, new LocalFileStorage(config.uploadsDir));
  const app = await buildApp({
    config,
    log,
    sql,
    redis,
    clock,
    eventLoop,
    shutdown,
    version: pkg.version,
    startedAt,
    drivers,
  });
  // Фоновые задачи (раз в час, под арендой в Redis): просроченные документы водителей, чистка refresh-токенов
  const jobs = startIdentityJobs({ sql, redis, clock, log }, drivers);
  shutdown.register("identity-jobs", () => jobs.stop());

  // Последний зарегистрированный — первый при остановке: сначала перестаём принимать запросы
  shutdown.register("http", () => app.close());

  await app.listen({ host: config.http.host, port: config.http.port });
  const base = `http://${config.http.host}:${config.http.port}`;
  log.info({ api: base, docs: config.appEnv === "production" ? null : `${base}/docs` }, "API запущен");
}

main().catch((err) => {
  console.error("Не удалось запустить API:", err);
  process.exit(1);
});
