import {
  AcceptOfferResponse,
  CurrentOfferResponse,
  DeclineOfferBody,
  DispatchBatchDetailResponse,
  DispatchBatchSummaryDto,
  DispatchChaosDto,
  DispatchConfigDto,
  DispatchMetricsResponse,
  DispatchSessionInspectResponse,
  DriverDestinationDto,
  InvariantsReportResponse,
  SetDriverDestinationBody,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireFreshRole, createRequireRole, getAuthUser } from "../identity";

const IdParams = z.object({ id: z.uuid() });
const OrderIdParams = z.object({ orderId: z.uuid() });

export function registerDispatchRoutes(app: App, deps: AppDeps): void {
  const dispatch = deps.dispatch;
  if (!dispatch) throw new Error("DispatchService must be initialized before registering dispatch routes");

  const requireDriver = createRequireRole(deps, "driver");
  const requireAdmin = createRequireFreshRole(deps, "admin");

  // --- Водитель: текущий оффер, принять, отклонить ---

  app.get(
    "/api/v1/driver/offers/current",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["dispatch"],
        summary: "Текущий ожидающий оффер водителя (для восстановления после перезагрузки)",
        response: { 200: CurrentOfferResponse },
      },
    },
    async (req) => dispatch.getCurrentOffer(getAuthUser(req).id),
  );

  app.post(
    "/api/v1/driver/offers/:id/accept",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["dispatch"],
        summary: "Принять оффер (идемпотентно по offerId)",
        params: IdParams,
        response: { 200: AcceptOfferResponse },
      },
    },
    async (req) => dispatch.acceptOffer(getAuthUser(req), req.params.id),
  );

  app.post(
    "/api/v1/driver/offers/:id/decline",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["dispatch"],
        summary: "Отклонить оффер",
        params: IdParams,
        body: DeclineOfferBody.optional(),
        response: { 204: z.null() },
      },
    },
    async (req, reply) => {
      await dispatch.declineOffer(getAuthUser(req), req.params.id, req.body?.reason ?? "other");
      return reply.status(204).send(null);
    },
  );

  // --- Водитель: фильтр «еду домой» (Фаза 12, до 2 раз в сутки) ---

  app.get(
    "/api/v1/driver/destination",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["dispatch", "driver"],
        summary: "Состояние фильтра «еду домой»",
        response: { 200: DriverDestinationDto },
      },
    },
    async (req) => dispatch.getDriverDestination(getAuthUser(req).id),
  );

  app.put(
    "/api/v1/driver/destination",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["dispatch", "driver"],
        summary: "Включить фильтр «еду домой» (макс. 2 использования в сутки)",
        body: SetDriverDestinationBody,
        response: { 200: DriverDestinationDto },
      },
    },
    async (req) => dispatch.setDriverDestination(getAuthUser(req).id, req.body.lat, req.body.lon),
  );

  app.delete(
    "/api/v1/driver/destination",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["dispatch", "driver"],
        summary: "Выключить фильтр «еду домой»",
        response: { 200: DriverDestinationDto },
      },
    },
    async (req) => dispatch.clearDriverDestination(getAuthUser(req).id),
  );

  // --- Админ: инспектор сессии, метрики и батчи (Фаза 12) ---

  app.get(
    "/api/v1/admin/dispatch/batches",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["dispatch", "admin"],
        summary: "История батчей диспетчеризации (Венгерский алгоритм vs жадный)",
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }),
        response: { 200: z.object({ items: z.array(DispatchBatchSummaryDto) }) },
      },
    },
    async (req) => ({ items: await dispatch.listBatches(req.query.limit) }),
  );

  app.get(
    "/api/v1/admin/dispatch/batches/:id",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["dispatch", "admin"],
        summary: "Детали батча диспетчеризации (назначенные пары, стоимости)",
        params: IdParams,
        response: { 200: DispatchBatchDetailResponse },
      },
    },
    async (req) => dispatch.getBatchDetail(req.params.id),
  );

  app.get(
    "/api/v1/admin/dispatch/sessions/:orderId",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["dispatch"],
        summary: "Инспектор сессии диспетчеризации заказа (раунды, кандидаты, офферы)",
        params: OrderIdParams,
        response: { 200: DispatchSessionInspectResponse },
      },
    },
    async (req) => dispatch.getSessionInspect(req.params.orderId),
  );

  app.get(
    "/api/v1/admin/dispatch/metrics",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["dispatch"],
        summary: "Метрики диспетчеризации (p50/p95 времени назначения, acceptance rate, no_drivers)",
        querystring: z.object({ window: z.enum(["1h", "6h", "24h"]).default("1h") }),
        response: { 200: DispatchMetricsResponse },
      },
    },
    async (req) => dispatch.getMetrics(req.query.window),
  );

  // --- Dev-инструменты (конфиг, хаос, инварианты, ручная сверка) ---

  if (deps.config.appEnv !== "production") {
    app.get(
      "/api/v1/dev/dispatch/config",
      {
        schema: {
          tags: ["dev"],
          summary: "Текущие параметры диспетчеризации и хаос-флаги",
          response: {
            200: z.object({ config: DispatchConfigDto, chaos: DispatchChaosDto }),
          },
        },
      },
      async () => ({ config: dispatch.getConfig(), chaos: dispatch.getChaos() }),
    );

    app.put(
      "/api/v1/dev/dispatch/config",
      {
        schema: {
          tags: ["dev"],
          summary: "Изменить параметры диспетчеризации на лету (стратегия, радиусы, TTL)",
          body: DispatchConfigDto.partial(),
          response: { 200: DispatchConfigDto },
        },
      },
      async (req) => dispatch.updateConfig(req.body),
    );

    app.put(
      "/api/v1/dev/chaos",
      {
        schema: {
          tags: ["dev"],
          summary: "Настроить хаос-режим диспетчеризации для проверки отказоустойчивости",
          body: DispatchChaosDto.partial(),
          response: { 200: DispatchChaosDto },
        },
      },
      async (req) => dispatch.updateChaos(req.body),
    );

    app.get(
      "/api/v1/dev/invariants",
      {
        schema: {
          tags: ["dev"],
          summary: "Проверить SQL- и Redis-инварианты диспетчеризации и заказов",
          response: { 200: InvariantsReportResponse },
        },
      },
      async () => dispatch.checkInvariants(),
    );

    app.post(
      "/api/v1/dev/dispatch/reconcile",
      {
        schema: {
          tags: ["dev"],
          summary: "Принудительно запустить сверку Redis ↔ PostgreSQL",
          response: {
            200: z.object({ fixes: z.number().int().nonnegative(), details: z.array(z.string()) }),
          },
        },
      },
      async () => dispatch.reconcile(),
    );

    app.post(
      "/api/v1/dev/dispatch/batch/run",
      {
        schema: {
          tags: ["dev"],
          summary: "Принудительно выполнить один цикл батч-матчинга по зоне (Фаза 12)",
          body: z.object({ area: z.string().optional() }).optional(),
          response: { 200: z.object({ batch: DispatchBatchSummaryDto.nullable() }) },
        },
      },
      async (req) => ({ batch: await dispatch.runBatchCycle(req.body?.area) }),
    );
  }
}
