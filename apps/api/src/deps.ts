import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { GeocodingGateway } from "./modules/geo";
import type { PricingService } from "./modules/pricing";
import type { RoutingService } from "./modules/routing";
import type { Clock } from "./platform/clock";
import type { Config } from "./platform/config";
import type { Sql } from "./platform/db";
import type { EventLoopMonitor } from "./platform/event-loop";

/**
 * Всё, что нужно приложению извне. buildApp получает зависимости параметром,
 * поэтому в тестах их легко подменить (другой Redis, замороженные часы и т. п.).
 */
export type AppDeps = {
  config: Config;
  log: Logger;
  sql: Sql;
  redis: Redis;
  clock: Clock;
  eventLoop: EventLoopMonitor;
  shutdown: { readonly isShuttingDown: boolean };
  version: string;
  startedAt: Date;
  geocoding?: GeocodingGateway;
  routing?: RoutingService;
  pricing?: PricingService;
};
