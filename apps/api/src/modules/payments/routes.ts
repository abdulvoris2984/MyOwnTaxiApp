import {
  AddCardBody,
  DriverBalanceResponse,
  DriverCashConfirmBody,
  FinalFareResponse,
  FinanceInvariantsResponse,
  PaymentMethodDto,
  PayoutBody,
  PayoutDto,
  PromoRedeemBody,
  PromoValidateBody,
  PromoValidateResponse,
  RatingBody,
  RatingDto,
  ReceiptResponse,
  RefundBody,
  RefundDto,
  TipBody,
  TipResponse,
  TrialBalanceResponse,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireFreshRole, createRequireRole, createRequireUser, getAuthUser } from "../identity";

const OrderIdParams = z.object({ id: z.uuid() });

export function registerPaymentRoutes(app: App, deps: AppDeps): void {
  const payments = deps.payments;
  if (!payments) throw new Error("PaymentsService must be initialized before registering payment routes");

  const requireUser = createRequireUser(deps);
  const requireDriver = createRequireRole(deps, "driver");
  const requireAdmin = createRequireFreshRole(deps, "admin");

  // --- Способы оплаты ---

  app.get(
    "/api/v1/payments/methods",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Список сохранённых карт пользователя (только токены/last4)",
        response: { 200: z.object({ items: z.array(PaymentMethodDto) }) },
      },
    },
    async (req) => ({ items: await payments.listPaymentMethods(getAuthUser(req).id) }),
  );

  app.post(
    "/api/v1/payments/methods",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Добавить тестовую карту через mock-токенизацию",
        body: AddCardBody,
        response: { 201: PaymentMethodDto },
      },
    },
    async (req, reply) => reply.code(201).send(await payments.addPaymentMethod(getAuthUser(req).id, req.body)),
  );

  app.delete(
    "/api/v1/payments/methods/:id",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Удалить способ оплаты",
        params: OrderIdParams,
        response: { 204: z.null() },
      },
    },
    async (req, reply) => {
      await payments.deletePaymentMethod(getAuthUser(req).id, req.params.id);
      return reply.code(204).send(null);
    },
  );

  // --- Финальная цена, чек, чаевые, оценки ---

  app.get(
    "/api/v1/orders/:id/fare",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Финальная детализация стоимости поездки",
        params: OrderIdParams,
        response: { 200: FinalFareResponse },
      },
    },
    async (req) => payments.getOrderFare(getAuthUser(req), req.params.id),
  );

  app.get(
    "/api/v1/orders/:id/receipt",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Чек поездки со сквозным номером без дыр",
        params: OrderIdParams,
        response: { 200: ReceiptResponse },
      },
    },
    async (req) => payments.getOrderReceipt(getAuthUser(req), req.params.id),
  );

  app.post(
    "/api/v1/orders/:id/tip",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Оставить чаевые водителю (100% в баланс водителя, идемпотентно)",
        params: OrderIdParams,
        body: TipBody,
        response: { 200: TipResponse },
      },
    },
    async (req) => {
      const idemp = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
      return payments.createTip(getAuthUser(req), req.params.id, req.body.amountMinor, idemp);
    },
  );

  app.post(
    "/api/v1/orders/:id/rating",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Оценить поездку (1–5 звёзд, байесовский рейтинг, блокировка пары при ≤ 2)",
        params: OrderIdParams,
        body: RatingBody,
        response: { 201: RatingDto },
      },
    },
    async (req, reply) => reply.code(201).send(await payments.submitRating(getAuthUser(req), req.params.id, req.body)),
  );

  // --- Промокоды ---

  app.post(
    "/api/v1/promos/validate",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Проверить промокод и рассчитать скидку",
        body: PromoValidateBody,
        response: { 200: PromoValidateResponse },
      },
    },
    async (req) => payments.validatePromo(getAuthUser(req).id, req.body.code, req.body.fareMinor),
  );

  app.post(
    "/api/v1/promos/redeem",
    {
      preHandler: requireUser,
      schema: {
        tags: ["payments"],
        summary: "Атомарно зарезервировать промокод (защита от гонки последнего использования)",
        body: PromoRedeemBody,
        response: {
          201: z.object({
            redemptionId: z.uuid(),
            code: z.string(),
            discountMinor: z.number().int().nonnegative(),
          }),
        },
      },
    },
    async (req, reply) =>
      reply
        .code(201)
        .send(
          await payments.redeemPromoAtomic(getAuthUser(req).id, req.body.code, req.body.fareMinor, req.body.orderId),
        ),
  );

  // --- Водитель: наличные, баланс, выплаты ---

  app.post(
    "/api/v1/driver/orders/:id/cash",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["payments", "driver"],
        summary: "Подтвердить получение наличных (проводка комиссии) или зафиксировать неоплату",
        params: OrderIdParams,
        body: DriverCashConfirmBody,
        response: { 200: z.object({ status: z.string() }) },
      },
    },
    async (req) => payments.confirmCashCollected(getAuthUser(req), req.params.id, req.body.collected),
  );

  app.get(
    "/api/v1/driver/balance",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["payments", "driver"],
        summary: "Текущий баланс водителя из ledger и байесовский рейтинг",
        response: { 200: DriverBalanceResponse },
      },
    },
    async (req) => payments.getDriverBalance(getAuthUser(req).id),
  );

  app.post(
    "/api/v1/driver/payouts",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["payments", "driver"],
        summary: "Запросить выплату водителю (идемпотентно по Idempotency-Key)",
        body: PayoutBody,
        response: { 201: PayoutDto },
      },
    },
    async (req, reply) => {
      const idemp =
        typeof req.headers["idempotency-key"] === "string" && req.headers["idempotency-key"].trim().length > 0
          ? req.headers["idempotency-key"].trim()
          : `auto-${Date.now()}`;
      return reply.code(201).send(await payments.createDriverPayout(getAuthUser(req).id, req.body.amountMinor, idemp));
    },
  );

  // --- Вебхук Mock PSP (изолированный плагин для сохранения сырого буфера до JSON-парсинга) ---

  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });

    scope.post(
      "/api/v1/webhooks/psp",
      {
        schema: {
          tags: ["payments"],
          summary: "Вебхук Mock PSP (HMAC-SHA256 по сырому телу, replay-окно 300 с, дедупликация)",
        },
      },
      async (req) => {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}), "utf8");
        const sig =
          typeof req.headers["x-mock-psp-signature"] === "string" ? req.headers["x-mock-psp-signature"] : undefined;
        return payments.handlePspWebhook(raw, sig);
      },
    );
  });

  // --- Админ: оборотно-сальдовая ведомость и возвраты ---

  app.get(
    "/api/v1/admin/ledger/trial-balance",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["payments", "admin"],
        summary: "Оборотно-сальдовая ведомость (сумма всех счетов всегда = 0)",
        response: { 200: TrialBalanceResponse },
      },
    },
    async () => payments.getTrialBalance(),
  );

  app.post(
    "/api/v1/admin/orders/:id/refund",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["payments", "admin"],
        summary: "Полный или частичный возврат со сторнирующими проводками (platform / driver)",
        params: OrderIdParams,
        body: RefundBody,
        response: { 201: RefundDto },
      },
    },
    async (req, reply) =>
      reply.code(201).send(await payments.createAdminRefund(getAuthUser(req), req.params.id, req.body)),
  );

  // --- Dev: проверка финансовых инвариантов ---

  if (deps.config.appEnv !== "production") {
    app.get(
      "/api/v1/dev/finance/invariants",
      {
        schema: {
          tags: ["dev"],
          summary: "Проверить финансовые инварианты (оборотка = 0, баланс проводок, чеки, промокоды)",
          response: { 200: FinanceInvariantsResponse },
        },
      },
      async () => payments.checkFinanceInvariants(),
    );
  }
}
