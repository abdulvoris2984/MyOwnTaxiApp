import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { jsonSchemaTransform } from "fastify-type-provider-zod";
import type { AppDeps } from "./deps";
import { registerDevRoutes } from "./modules/dev/routes";
import { GeocodingGateway } from "./modules/geo";
import { registerGeoRoutes } from "./modules/geo/routes";
import { registerHealthRoutes } from "./modules/health/routes";
import { registerDevAuth } from "./modules/identity";
import { registerMetaRoutes } from "./modules/meta/routes";
import { PricingService, registerPricingRoutes } from "./modules/pricing";
import { RoutingService, registerRoutingRoutes } from "./modules/routing";
import { registerErrorHandling } from "./platform/errors";
import { createHttpApp } from "./platform/http";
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
  const fullDeps: AppDeps = { ...deps, geocoding, routing, pricing };

  registerRequestContext(app);
  registerErrorHandling(app);
  registerDevAuth(app);

  // Базовые security-заголовки. CSP выключен: API отдаёт JSON, а Swagger UI в dev требует inline-скриптов (вернёмся в Фазе 14).
  await app.register(helmet, { contentSecurityPolicy: false });
  // Разрешаем запросы с фронтенда (другой порт = другой origin) и даём ему прочитать x-request-id и retry-after.
  // Методы перечисляем явно: по умолчанию @fastify/cors разрешает только GET/HEAD/POST, и браузер блокирует PUT.
  await app.register(cors, {
    origin: deps.config.corsOrigins,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    exposedHeaders: ["x-request-id", "retry-after"],
  });

  if (!isProduction) {
    await app.register(swagger, {
      openapi: {
        info: { title: "YandexClone API", version: deps.version, description: "Учебный агрегатор такси" },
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
  if (!isProduction) registerDevRoutes(app, fullDeps, { geocoding, routing, pricing });

  return app;
}
