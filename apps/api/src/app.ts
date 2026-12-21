import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { jsonSchemaTransform } from "fastify-type-provider-zod";
import type { AppDeps } from "./deps";
import { registerDevRoutes } from "./modules/dev/routes";
import { DispatchService, registerDispatchRoutes } from "./modules/dispatch";
import { GeocodingGateway } from "./modules/geo";
import { registerGeoRoutes } from "./modules/geo/routes";
import { registerHealthRoutes } from "./modules/health/routes";
import {
  AuthService,
  DevInboxSmsSender,
  DriversService,
  LocalFileStorage,
  loadJwtKeyStore,
  registerAuth,
} from "./modules/identity";
import { registerAuthRoutes } from "./modules/identity/auth.routes";
import { MAX_DOCUMENT_BYTES, registerAdminRoutes, registerDriverRoutes } from "./modules/identity/drivers.routes";
import { registerMetaRoutes } from "./modules/meta/routes";
import { OrderService, registerOrderRoutes } from "./modules/orders";
import { PaymentsService, registerPaymentRoutes } from "./modules/payments";
import { PricingService, registerPricingRoutes } from "./modules/pricing";
import { RealtimeService, registerRealtimeRoutes } from "./modules/realtime";
import { RoutingService, registerRoutingRoutes } from "./modules/routing";
import { registerSecurityRoutes, SecurityService } from "./modules/security";
import { registerSurgeRoutes, SurgeService } from "./modules/surge";
import { registerTrackingRoutes, TrackingService } from "./modules/tracking";
import { registerTripRoutes, TripService } from "./modules/trip";
import { registerErrorHandling } from "./platform/errors";
import { createHttpApp } from "./platform/http";
import { MetricsRegistry } from "./platform/metrics/registry";
import { registerRequestContext } from "./platform/request-context";

/**
 * Фабрика приложения: собирает Fastify из готовых зависимостей, но НЕ слушает порт.
 * Тесты вызывают её и шлют запросы через app.inject() — без сети и реального порта.
 */
export async function buildApp(deps: AppDeps) {
  const app = createHttpApp(deps.log);
  const isProduction = deps.config.appEnv === "production";
  const geocoding = deps.geocoding ?? new GeocodingGateway(deps);
  const routing = deps.routing ?? new RoutingService(deps);
  const pricing = deps.pricing ?? new PricingService(deps, routing);
  const jwtKeys = deps.jwtKeys ?? loadJwtKeyStore(deps.config, deps.log);
  const sms = deps.sms ?? new DevInboxSmsSender(deps);
  const auth = deps.auth ?? new AuthService({ ...deps, jwtKeys, sms });
  const drivers = deps.drivers ?? new DriversService(deps, new LocalFileStorage(deps.config.uploadsDir));
  const realtime = deps.realtime ?? new RealtimeService(deps, auth, drivers);
  const tracking = deps.tracking ?? new TrackingService(deps, drivers, routing);
  const orders = deps.orders ?? new OrderService(deps, drivers, realtime, tracking);
  const dispatch = deps.dispatch ?? new DispatchService(deps, orders, routing, realtime, tracking);
  const trip = deps.trip ?? new TripService(deps, orders, routing, realtime, tracking);
  const payments = deps.payments ?? new PaymentsService(deps, orders, realtime);
  const surge = deps.surge ?? new SurgeService(deps, realtime);
  const metrics = deps.metrics ?? new MetricsRegistry();
  const security = deps.security ?? new SecurityService(deps);
  const fullDeps: AppDeps = {
    ...deps,
    geocoding,
    routing,
    pricing,
    jwtKeys,
    sms,
    auth,
    drivers,
    realtime,
    tracking,
    orders,
    dispatch,
    trip,
    payments,
    surge,
    security,
    metrics,
  };

  // Интеграция Фазы 6 и Фазы 11: ETA ближайшей машины, запись спроса (HLL) и динамический коэффициент surge
  pricing.setNearestEtaLookup((lat, lon, vehicleClass) => tracking.getNearestEtaForPickup(lat, lon, vehicleClass));
  pricing.setSurgeHooks({
    lookup: (areaCode, pickup) => surge.getSurgeForPoint(areaCode, pickup),
    recordDemand: (areaCode, pickup, userId) => surge.recordQuoteDemand(areaCode, pickup, userId),
  });
  tracking.attachToRealtime(realtime);

  // Интеграция Фаз 4 и 5: отзыв сессии → мгновенное отключение WS-вкладок на всех инстансах
  auth.setOnSessionsRevoked(async (sessionIds, reason) => {
    for (const sid of sessionIds) {
      await realtime.disconnectSession(sid, reason);
    }
  });

  // Интеграция Фаз 4 и 5: смена статуса профиля водителя → запись в realtime.notifications + WS-событие после коммита
  drivers.setOnStatusChanged(async (ev) => {
    const titles: Record<typeof ev.event, { title: string; body: string }> = {
      approve: {
        title: "Профиль водителя одобрен",
        body: ev.vehicleClass
          ? `Вы допущены к заказам в классе «${ev.vehicleClass}» — можно выходить на линию.`
          : "Ваш профиль одобрен — можно выходить на линию.",
      },
      reject: {
        title: "Заявка водителя отклонена",
        body: ev.reason ? `Причина: ${ev.reason}` : "Исправьте данные в анкете и отправьте заявку повторно.",
      },
      suspend: {
        title: "Доступ водителя приостановлен",
        body: ev.reason ? `Причина: ${ev.reason}` : "Доступ временно приостановлен администратором.",
      },
      reinstate: {
        title: "Доступ водителя восстановлен",
        body: ev.reason ? `Комментарий: ${ev.reason}` : "Профиль снова активен — можно выходить на линию.",
      },
    };
    const msg = titles[ev.event];
    await realtime.notifyUser("driver", ev.userId, {
      kind: `driver_profile_${ev.event}`,
      title: msg.title,
      body: msg.body,
      payload: {
        status: ev.status,
        version: ev.version,
        ...(ev.vehicleClass ? { vehicleClass: ev.vehicleClass } : {}),
        ...(ev.reason ? { reason: ev.reason } : {}),
      },
    });
  });

  // Подключаем Socket.IO к HTTP-серверу при реальном listen() (в app.inject-тестах лишних сокетов не создаётся)
  app.addHook("onListen", async () => {
    await realtime.attach(app.server);
    orders.startBackgroundWorkers();
    if (process.env.DISPATCH_IN_PROCESS !== "false") {
      dispatch.startBackgroundWorkers();
    }
    surge.startBackgroundJob();
  });
  app.addHook("onClose", async () => {
    surge.stop();
    await dispatch.stop();
    await orders.stop();
    await tracking.stop();
    await realtime.gracefulShutdown();
  });

  registerRequestContext(app);
  registerErrorHandling(app);
  registerAuth(app);

  // Фаза 14: сбор RED-метрик Prometheus по шаблону маршрута (без взрыва кардинальности)
  const reqStartTimes = new WeakMap<object, number>();
  app.addHook("onRequest", async (req) => {
    reqStartTimes.set(req, performance.now());
  });
  app.addHook("onResponse", async (req, reply) => {
    const started = reqStartTimes.get(req);
    const route = req.routeOptions?.url ?? "unmatched";
    if (route === "/metrics") return;
    const status = String(reply.statusCode);
    metrics.incCounter("http_requests_total", { method: req.method, route, status });
    if (started !== undefined) {
      metrics.observeHistogram(
        "http_request_duration_seconds",
        { method: req.method, route },
        (performance.now() - started) / 1000,
      );
    }
  });

  // Фаза 15: проверка минимальной версии PWA-клиента (426 Upgrade Required при устаревшем X-App-Version)
  const MIN_CLIENT_SEMVER = [1, 0, 0] as const;
  app.addHook("onRequest", async (req, reply) => {
    const rawVer = req.headers["x-app-version"];
    if (typeof rawVer !== "string" || !rawVer.trim()) return;
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(rawVer.trim());
    if (!m) return;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    const patch = Number(m[3]);
    const tooOld =
      major < MIN_CLIENT_SEMVER[0] ||
      (major === MIN_CLIENT_SEMVER[0] && minor < MIN_CLIENT_SEMVER[1]) ||
      (major === MIN_CLIENT_SEMVER[0] && minor === MIN_CLIENT_SEMVER[1] && patch < MIN_CLIENT_SEMVER[2]);
    if (tooOld) {
      return reply.code(426).send({
        error: {
          code: "UPGRADE_REQUIRED",
          message: "Версия приложения устарела — обновите страницу для загрузки новой версии",
          details: { minSupported: MIN_CLIENT_SEMVER.join("."), received: rawVer.trim() },
        },
        requestId: req.id,
      });
    }
  });

  // Фаза 14: заголовки безопасности (CSP с поддержкой MapLibre worker blob:, HSTS в prod, Referrer-Policy, Permissions-Policy)
  await app.register(helmet, {
    referrerPolicy: { policy: "no-referrer" },
    hsts: isProduction ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    contentSecurityPolicy: isProduction
      ? {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", "data:", "blob:"],
            workerSrc: ["'self'", "blob:"],
            connectSrc: ["'self'", "ws:", "wss:"],
            frameAncestors: ["'none'"],
          },
        }
      : false,
  });
  app.addHook("onSend", async (_req, reply) => {
    reply.header("permissions-policy", "geolocation=(self), camera=(), microphone=()");
  });
  // Разрешаем запросы с фронтенда (другой порт = другой origin) и даём ему прочитать x-request-id, x-trace-id и retry-after.
  // Методы перечисляем явно: по умолчанию @fastify/cors разрешает только GET/HEAD/POST, и браузер блокирует PUT.
  await app.register(cors, {
    origin: deps.config.corsOrigins,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    exposedHeaders: ["x-request-id", "x-trace-id", "traceparent", "retry-after"],
    // cookie (refresh) нужен только для same-origin через прокси Vite; кросс-доменные запросы его не получат
    credentials: false,
  });
  // Разбор Cookie (refresh-токен) и multipart (загрузка документов: 1 файл ≤ 5 МБ)
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 5, parts: 8 } });

  if (!isProduction) {
    await app.register(swagger, {
      openapi: {
        info: { title: "YandexClone API", version: deps.version, description: "Учебный агрегатор такси" },
        components: {
          securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
        },
        security: [{ bearerAuth: [] }],
      },
      transform: jsonSchemaTransform,
    });
    await app.register(swaggerUi, { routePrefix: "/docs" });
  }

  registerHealthRoutes(app, fullDeps);
  registerMetaRoutes(app, fullDeps);
  registerGeoRoutes(app, fullDeps, geocoding);
  registerRoutingRoutes(app, fullDeps, routing, () => pricing.resolveCurrentEtaContext());
  registerPricingRoutes(app, fullDeps, pricing);
  registerAuthRoutes(app, fullDeps, { drivers, jwtKeys });
  registerDriverRoutes(app, fullDeps, drivers);
  await registerAdminRoutes(app, fullDeps, drivers);
  registerRealtimeRoutes(app, fullDeps, realtime);
  registerTrackingRoutes(app, fullDeps, tracking);
  registerOrderRoutes(app, fullDeps, orders);
  registerDispatchRoutes(app, fullDeps);
  registerTripRoutes(app, fullDeps);
  registerPaymentRoutes(app, fullDeps);
  registerSurgeRoutes(app, fullDeps);
  registerSecurityRoutes(app, fullDeps, security);
  if (!isProduction)
    registerDevRoutes(app, fullDeps, { geocoding, routing, pricing, drivers, realtime, tracking, orders });

  return app;
}
