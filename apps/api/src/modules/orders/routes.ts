import {
  AdminCancelOrderBody,
  AdminOrderDetailsResponse,
  AdminOrdersQuery,
  CancelOrderBody,
  CancelOrderResponse,
  CreateOrderBody,
  CreateOrderResponse,
  DriverCancelOrderBody,
  DriverCompleteOrderBody,
  DriverLocationActionBody,
  DriverStartOrderBody,
  OrderActiveResponse,
  OrderDto,
  OrderEventsResponse,
  OrderHistoryQuery,
  OrderHistoryResponse,
  OrderIdParams,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireFreshRole, createRequireRole, createRequireUser, getAuthUser } from "../identity";
import type { OrderService } from "./orders.service";

export function registerOrderRoutes(app: App, deps: AppDeps, orders: OrderService): void {
  const requireUser = createRequireUser(deps);
  const requireDriver = createRequireRole(deps, "driver");
  const requireAdmin = createRequireFreshRole(deps, "admin");

  // --- Пассажир ---

  app.post(
    "/api/v1/orders",
    {
      preHandler: requireUser,
      schema: {
        tags: ["orders", "passenger"],
        summary: "Создать заказ по quoteId (требует Idempotency-Key, цена берётся только с сервера)",
        body: CreateOrderBody,
        response: { 201: CreateOrderResponse },
      },
    },
    async (req, reply) => {
      const actor = getAuthUser(req);
      const idempKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
      const res = await orders.createOrder(actor, req.body, idempKey);
      return reply.code(201).send(res);
    },
  );

  app.get(
    "/api/v1/orders/active",
    {
      preHandler: requireUser,
      schema: {
        tags: ["orders", "passenger"],
        summary: "Текущий активный заказ пассажира",
        response: { 200: OrderActiveResponse },
      },
    },
    async (req) => ({ order: await orders.getActiveOrderForPassenger(getAuthUser(req).id) }),
  );

  app.get(
    "/api/v1/orders",
    {
      preHandler: requireUser,
      schema: {
        tags: ["orders", "passenger"],
        summary: "История заказов пассажира (keyset-пагинация без OFFSET)",
        querystring: OrderHistoryQuery,
        response: { 200: OrderHistoryResponse },
      },
    },
    async (req) =>
      orders.listOrders({
        passengerId: getAuthUser(req).id,
        cursor: req.query.cursor,
        limit: req.query.limit,
      }),
  );

  app.get(
    "/api/v1/orders/:id",
    {
      preHandler: requireUser,
      schema: {
        tags: ["orders"],
        summary: "Детали заказа (BOLA-защита: только участник или админ, иначе 404)",
        params: OrderIdParams,
        response: { 200: z.object({ order: OrderDto }) },
      },
    },
    async (req) => ({ order: await orders.getOrderForActor(getAuthUser(req), req.params.id) }),
  );

  app.get(
    "/api/v1/orders/:id/events",
    {
      preHandler: requireUser,
      schema: {
        tags: ["orders"],
        summary: "Append-only журнал переходов заказа",
        params: OrderIdParams,
        response: { 200: OrderEventsResponse },
      },
    },
    async (req) => ({ items: await orders.getOrderEventsForActor(getAuthUser(req), req.params.id) }),
  );

  app.post(
    "/api/v1/orders/:id/cancel",
    {
      preHandler: requireUser,
      schema: {
        tags: ["orders", "passenger"],
        summary: "Отменить заказ пассажиром (идемпотентно; политика платной отмены)",
        params: OrderIdParams,
        body: CancelOrderBody,
        response: { 200: CancelOrderResponse },
      },
    },
    async (req) => orders.passengerCancel(getAuthUser(req), req.params.id, req.body),
  );

  // --- Водитель ---

  app.get(
    "/api/v1/driver/orders/active",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["orders", "driver"],
        summary: "Текущий активный заказ водителя",
        response: { 200: OrderActiveResponse },
      },
    },
    async (req) => ({ order: await orders.getActiveOrderForDriver(getAuthUser(req).id) }),
  );

  app.get(
    "/api/v1/driver/orders",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["orders", "driver"],
        summary: "История заказов водителя (keyset-пагинация)",
        querystring: OrderHistoryQuery,
        response: { 200: OrderHistoryResponse },
      },
    },
    async (req) =>
      orders.listOrders({
        driverId: getAuthUser(req).id,
        cursor: req.query.cursor,
        limit: req.query.limit,
      }),
  );

  app.post(
    "/api/v1/driver/orders/:id/arrive",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["orders", "driver"],
        summary: "Водитель прибыл на точку подачи (проверка ≤ 150 м)",
        params: OrderIdParams,
        body: DriverLocationActionBody.optional(),
        response: { 200: z.object({ order: OrderDto }) },
      },
    },
    async (req) => ({
      order: await orders.driverArrive(getAuthUser(req), req.params.id, {
        location: req.body?.location,
        expectedVersion: req.body?.expectedVersion,
      }),
    }),
  );

  app.post(
    "/api/v1/driver/orders/:id/start",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["orders", "driver"],
        summary: "Начать поездку (driver_arrived → in_progress; опциональная проверка PIN)",
        params: OrderIdParams,
        body: DriverStartOrderBody.optional(),
        response: { 200: z.object({ order: OrderDto }) },
      },
    },
    async (req) => ({
      order: await orders.driverStart(getAuthUser(req), req.params.id, {
        pin: req.body?.pin,
        expectedVersion: req.body?.expectedVersion,
      }),
    }),
  );

  app.post(
    "/api/v1/driver/orders/:id/complete",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["orders", "driver"],
        summary: "Завершить поездку (in_progress → completed; проверка геофенса 300 м)",
        params: OrderIdParams,
        body: DriverCompleteOrderBody.optional(),
        response: { 200: z.object({ order: OrderDto }) },
      },
    },
    async (req) => ({
      order: await orders.driverComplete(getAuthUser(req), req.params.id, {
        location: req.body?.location,
        reason: req.body?.reason,
        expectedVersion: req.body?.expectedVersion,
      }),
    }),
  );

  app.post(
    "/api/v1/driver/orders/:id/cancel",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["orders", "driver"],
        summary: "Водитель отказывается от назначенного заказа (возврат в searching)",
        params: OrderIdParams,
        body: DriverCancelOrderBody,
        response: { 200: z.object({ order: OrderDto }) },
      },
    },
    async (req) => ({
      order: await orders.driverCancel(getAuthUser(req), req.params.id, {
        reason: req.body.reason,
        expectedVersion: req.body.expectedVersion,
      }),
    }),
  );

  app.post(
    "/api/v1/driver/orders/:id/no-show",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["orders", "driver"],
        summary: "Неявка пассажира после 5 минут ожидания",
        params: OrderIdParams,
        body: DriverLocationActionBody.optional(),
        response: { 200: z.object({ order: OrderDto }) },
      },
    },
    async (req) => ({
      order: await orders.driverNoShow(getAuthUser(req), req.params.id, req.body?.expectedVersion),
    }),
  );

  // --- Админ ---

  app.get(
    "/api/v1/admin/orders",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["admin", "orders"],
        summary: "Список заказов с фильтром по статусу (keyset-пагинация)",
        querystring: AdminOrdersQuery,
        response: { 200: OrderHistoryResponse },
      },
    },
    async (req) =>
      orders.listOrders({
        status: req.query.status,
        cursor: req.query.cursor,
        limit: req.query.limit,
      }),
  );

  app.get(
    "/api/v1/admin/orders/:id",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["admin", "orders"],
        summary: "Полная карточка заказа: состояние + журнал переходов + строки outbox",
        params: OrderIdParams,
        response: { 200: AdminOrderDetailsResponse },
      },
    },
    async (req) => orders.getAdminOrderDetails(req.params.id),
  );

  app.post(
    "/api/v1/admin/orders/:id/cancel",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["admin", "orders"],
        summary: "Принудительная отмена заказа администратором",
        params: OrderIdParams,
        body: AdminCancelOrderBody,
        response: { 200: z.object({ order: OrderDto }) },
      },
    },
    async (req) => ({ order: await orders.adminCancel(getAuthUser(req), req.params.id, req.body.reason) }),
  );
}
