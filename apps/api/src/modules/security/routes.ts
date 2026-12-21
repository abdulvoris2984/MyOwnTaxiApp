import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireRole, createRequireUser, getAuthUser } from "../identity";
import type { SecurityService } from "./security.service";

export function registerSecurityRoutes(app: App, deps: AppDeps, security: SecurityService): void {
  const requireUser = createRequireUser(deps);
  const requireAdmin = createRequireRole(deps, "admin");

  // --- Prometheus /metrics ---
  app.get(
    "/metrics",
    { schema: { tags: ["observability"], summary: "Метрики Prometheus (text format v0.0.4)" } },
    async (_req, reply) => {
      deps.metrics?.refreshRuntimeGauges(deps.eventLoop.lagMs());
      reply.type("text/plain; version=0.0.4; charset=utf-8");
      return deps.metrics ? deps.metrics.render() : "# metrics disabled\n";
    },
  );

  // --- Приватность пользователя (152-ФЗ / GDPR) ---
  app.post(
    "/api/v1/me/data-export",
    {
      preHandler: [requireUser],
      schema: { tags: ["privacy"], summary: "Сформировать экспорт персональных данных пользователя" },
    },
    async (req, reply) => {
      const user = getAuthUser(req);
      const res = await security.requestDataExport(user.id);
      return reply.code(202).send(res);
    },
  );

  app.get(
    "/api/v1/me/data-export",
    {
      preHandler: [requireUser],
      schema: { tags: ["privacy"], summary: "Список экспортов персональных данных пользователя" },
    },
    async (req) => {
      const user = getAuthUser(req);
      return { items: await security.listDataExports(user.id) };
    },
  );

  app.post(
    "/api/v1/me/delete-account",
    {
      preHandler: [requireUser],
      schema: { tags: ["privacy"], summary: "Запросить удаление аккаунта (период отмены 7 дней)" },
    },
    async (req) => {
      const user = getAuthUser(req);
      return security.requestAccountDeletion(user.id);
    },
  );

  app.delete(
    "/api/v1/me/delete-account",
    {
      preHandler: [requireUser],
      schema: { tags: ["privacy"], summary: "Отменить ожидающий запрос на удаление аккаунта" },
    },
    async (req) => {
      const user = getAuthUser(req);
      return security.cancelAccountDeletion(user.id);
    },
  );

  // --- Фаза 15: Web Push подписки PWA и журнал деплоев ---
  app.post(
    "/api/v1/me/push-subscriptions",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["pwa", "realtime"],
        summary: "Сохранить Web Push подписку устройства",
        body: z.object({
          ns: z.enum(["passenger", "driver"]),
          endpoint: z.string().url().max(1024),
          keys: z.object({ p256dh: z.string().min(8).max(512), auth: z.string().min(8).max(256) }),
        }),
      },
    },
    async (req, reply) => {
      const user = getAuthUser(req);
      const sub = await security.upsertPushSubscription({
        userId: user.id,
        ns: req.body.ns,
        endpoint: req.body.endpoint,
        p256dh: req.body.keys.p256dh,
        auth: req.body.keys.auth,
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 200) : null,
      });
      return reply.code(201).send(sub);
    },
  );

  app.get(
    "/api/v1/me/push-subscriptions",
    {
      preHandler: [requireUser],
      schema: { tags: ["pwa", "realtime"], summary: "Активные Web Push подписки пользователя" },
    },
    async (req) => ({ items: await security.listPushSubscriptions(getAuthUser(req).id) }),
  );

  app.delete(
    "/api/v1/me/push-subscriptions",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["pwa", "realtime"],
        summary: "Удалить Web Push подписку по endpoint",
        body: z.object({ endpoint: z.string().url().max(1024) }),
      },
    },
    async (req) => ({ deleted: await security.deletePushSubscription(getAuthUser(req).id, req.body.endpoint) }),
  );

  app.get(
    "/api/v1/admin/deployments",
    {
      preHandler: [requireUser, requireAdmin],
      schema: { tags: ["admin", "ops"], summary: "Журнал деплоев и откатов (ops.deployments)" },
    },
    async () => ({ items: await security.listDeployments() }),
  );

  // --- Админка: аудит и антифрод ---
  app.get(
    "/api/v1/admin/security/audit",
    {
      preHandler: [requireUser, requireAdmin],
      schema: {
        tags: ["admin", "security"],
        summary: "Append-only журнал действий администраторов",
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }),
      },
    },
    async (req) => ({ items: await security.listAdminAudit(req.query.limit) }),
  );

  app.get(
    "/api/v1/admin/risk/cases",
    {
      preHandler: [requireUser, requireAdmin],
      schema: {
        tags: ["admin", "risk"],
        summary: "Очередь кейсов антифрода",
        querystring: z.object({ status: z.enum(["open", "in_review", "resolved"]).optional() }),
      },
    },
    async (req) => ({ items: await security.listRiskCases(req.query.status) }),
  );

  app.post(
    "/api/v1/admin/risk/cases/:id/resolve",
    {
      preHandler: [requireUser, requireAdmin],
      schema: {
        tags: ["admin", "risk"],
        summary: "Закрыть кейс антифрода с вердиктом (записывается в ops.admin_audit)",
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          verdict: z.enum(["fraud", "legit", "unclear"]),
          actionTaken: z.string().max(100).optional(),
          notes: z.string().max(500).optional(),
        }),
      },
    },
    async (req) => {
      const admin = getAuthUser(req);
      return security.resolveRiskCase({
        caseId: req.params.id,
        adminId: admin.id,
        verdict: req.body.verdict,
        actionTaken: req.body.actionTaken,
        notes: req.body.notes,
        ip: req.ip,
        traceId: (req.headers["x-trace-id"] as string | undefined) ?? req.id,
      });
    },
  );

  app.get(
    "/api/v1/admin/risk/linked/:userId",
    {
      preHandler: [requireUser, requireAdmin],
      schema: {
        tags: ["admin", "risk"],
        summary: "Графовый поиск связанных аккаунтов по общим устройствам (WITH RECURSIVE)",
        params: z.object({ userId: z.string().uuid() }),
      },
    },
    async (req) => ({ cluster: await security.findLinkedAccounts(req.params.userId) }),
  );

  if (deps.config.appEnv !== "production") {
    app.post(
      "/api/v1/dev/risk/signal",
      {
        schema: {
          tags: ["dev", "risk"],
          summary: "Сгенерировать сигнал антифрода (проверка движка правил и открытия кейса)",
          body: z.object({
            subjectType: z.enum(["user", "driver", "pair", "device"]).default("driver"),
            subjectId: z.string().min(1).max(120),
            rule: z.enum([
              "gps_spoof_perfect_track",
              "gps_teleport_burst",
              "cancel_abuse",
              "surge_manipulation",
              "promo_multiaccount",
              "collusion_pair",
            ]),
            details: z.record(z.string(), z.unknown()).optional(),
          }),
        },
      },
      async (req) => security.recordFraudSignal(req.body),
    );
  }
}
