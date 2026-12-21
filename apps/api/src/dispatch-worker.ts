import { DispatchService } from "./modules/dispatch";
import { AuthService, DevInboxSmsSender, DriversService, LocalFileStorage, loadJwtKeyStore } from "./modules/identity";
import { OrderService } from "./modules/orders";
import { RealtimeService } from "./modules/realtime";
import { RoutingService } from "./modules/routing";
import { TrackingService } from "./modules/tracking";
import { systemClock } from "./platform/clock";
import { loadConfig } from "./platform/config";
import { createDb, waitForDb } from "./platform/db";
import { createLogger } from "./platform/logger";
import { createRedis, waitForRedis } from "./platform/redis";

/**
 * Точка запуска выделенного процесса `dispatch-worker` (Фаза 12, §12.1-J).
 * Использует только публичные интерфейсы модулей (ADR 0001).
 */
export async function startStandaloneDispatchWorker(): Promise<{ stop: () => Promise<void> }> {
  const config = loadConfig();
  const log = createLogger(config);
  const clock = systemClock;
  const sql = createDb(config);
  const redis = createRedis(config, log);
  await waitForDb(sql, log);
  await waitForRedis(redis);

  const deps = { config, sql, redis, clock, log };
  const jwtKeys = loadJwtKeyStore(config, log);
  const sms = new DevInboxSmsSender(deps);
  const auth = new AuthService({ ...deps, jwtKeys, sms });
  const drivers = new DriversService(deps, new LocalFileStorage(config.uploadsDir));
  const routing = new RoutingService(deps);
  const realtime = new RealtimeService(deps, auth, drivers);
  const tracking = new TrackingService(deps, drivers, routing);
  const orders = new OrderService(deps, drivers, realtime, tracking);
  const dispatch = new DispatchService(deps, orders, routing, realtime, tracking);

  dispatch.startBackgroundWorkers();

  return {
    stop: async () => {
      await dispatch.stop();
      await orders.stop();
      await tracking.stop();
      await redis.quit().catch(() => redis.disconnect());
      await sql.end({ timeout: 5 });
    },
  };
}
