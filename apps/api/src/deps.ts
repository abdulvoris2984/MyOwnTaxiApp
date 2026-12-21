import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { DispatchService } from "./modules/dispatch";
import type { GeocodingGateway } from "./modules/geo";
import type { AuthService, DriversService, JwtKeyStore, SmsSender } from "./modules/identity";
import type { OrderService } from "./modules/orders";
import type { PaymentsService } from "./modules/payments";
import type { PricingService } from "./modules/pricing";
import type { RealtimeService } from "./modules/realtime";
import type { RoutingService } from "./modules/routing";
import type { SecurityService } from "./modules/security";
import type { SurgeService } from "./modules/surge";
import type { TrackingService } from "./modules/tracking";
import type { TripService } from "./modules/trip";
import type { Clock } from "./platform/clock";
import type { Config } from "./platform/config";
import type { Sql } from "./platform/db";
import type { EventLoopMonitor } from "./platform/event-loop";
import type { MetricsRegistry } from "./platform/metrics/registry";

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
  /** Ключи подписи JWT. Не передан — buildApp загрузит их из infra/secrets/jwt (или создаст временный в dev) */
  jwtKeys?: JwtKeyStore;
  /** Отправка SMS. Не передан — dev-«входящие» в Redis */
  sms?: SmsSender;
  auth?: AuthService;
  drivers?: DriversService;
  realtime?: RealtimeService;
  tracking?: TrackingService;
  orders?: OrderService;
  dispatch?: DispatchService;
  trip?: TripService;
  payments?: PaymentsService;
  surge?: SurgeService;
  security?: SecurityService;
  metrics?: MetricsRegistry;
};
