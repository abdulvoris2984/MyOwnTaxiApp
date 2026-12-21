import {
  SurgeCellHistoryResponse,
  SurgeConfigDto,
  SurgeConversionResponse,
  SurgeEmergencyBody,
  SurgeHeatmapResponse,
  SurgeOverrideBody,
  SurgeTickResult,
  UpdateSurgeConfigBody,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireFreshRole, createRequireUser, getAuthUser } from "../identity";

const AreaParams = z.object({ area: z.string().min(2).max(16) });
const CellParams = z.object({ h3: z.string().min(10).max(20) });

export function registerSurgeRoutes(app: App, deps: AppDeps): void {
  const surge = deps.surge;
  if (!surge) throw new Error("SurgeService must be initialized before registering surge routes");

  const requireUser = createRequireUser(deps);
  const requireAdmin = createRequireFreshRole(deps, "admin");

  app.get(
    "/api/v1/surge/heatmap",
    {
      preHandler: requireUser,
      schema: {
        tags: ["surge"],
        summary: "Текущая тепловая карта коэффициентов surge по гексагонам H3 r8",
        querystring: z.object({ area: z.string().min(2).max(16).optional() }),
        response: { 200: SurgeHeatmapResponse },
      },
    },
    async (req) => surge.getHeatmap(req.query.area),
  );

  // --- Админ: конфиг, аварийный режим, история ячейки, конверсия ---

  app.get(
    "/api/v1/admin/surge/config/:area",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["surge", "admin"],
        summary: "Конфигурация surge для зоны обслуживания",
        params: AreaParams,
        response: { 200: SurgeConfigDto },
      },
    },
    async (req) => surge.getConfig(req.params.area),
  );

  app.put(
    "/api/v1/admin/surge/config/:area",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["surge", "admin"],
        summary: "Обновить конфигурацию surge (с записью в surge.config_history)",
        params: AreaParams,
        body: UpdateSurgeConfigBody,
        response: { 200: SurgeConfigDto },
      },
    },
    async (req) => surge.updateConfig(req.params.area, req.body, `admin:${getAuthUser(req).id}`),
  );

  app.post(
    "/api/v1/admin/surge/emergency",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["surge", "admin"],
        summary: "Включить/выключить аварийный режим surge (мгновенно ×1,0 везде)",
        body: SurgeEmergencyBody,
        response: { 200: SurgeConfigDto },
      },
    },
    async (req) => surge.setEmergency(req.body.area, req.body.enabled, `admin:${getAuthUser(req).id}`, req.body.reason),
  );

  app.get(
    "/api/v1/admin/surge/cells/:h3/history",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["surge", "admin"],
        summary: "История спроса, предложения и коэффициента по гексагону H3",
        params: CellParams,
        querystring: z.object({
          from: z.iso.datetime().optional(),
          to: z.iso.datetime().optional(),
        }),
        response: { 200: SurgeCellHistoryResponse },
      },
    },
    async (req) => {
      const now = deps.clock.now();
      const to = req.query.to ? new Date(req.query.to) : now;
      const from = req.query.from ? new Date(req.query.from) : new Date(to.getTime() - 3600_000);
      return surge.getCellHistory(req.params.h3, from, to);
    },
  );

  app.get(
    "/api/v1/admin/surge/conversion",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["surge", "admin"],
        summary: "Конверсия quotes → orders по корзинам коэффициента surge (width_bucket)",
        querystring: z.object({
          from: z.iso.datetime().optional(),
          to: z.iso.datetime().optional(),
        }),
        response: { 200: SurgeConversionResponse },
      },
    },
    async (req) => {
      const now = deps.clock.now();
      const to = req.query.to ? new Date(req.query.to) : now;
      const from = req.query.from ? new Date(req.query.from) : new Date(to.getTime() - 24 * 3600_000);
      return surge.getConversionByBuckets(from, to);
    },
  );

  // --- Dev: ручной шаг расчёта и override ячейки ---

  if (deps.config.appEnv !== "production") {
    app.post(
      "/api/v1/dev/surge/tick",
      {
        schema: {
          tags: ["dev"],
          summary: "Немедленно выполнить один шаг расчёта surge",
          body: z.object({ area: z.string().optional() }).optional(),
          response: { 200: SurgeTickResult },
        },
      },
      async (req) => surge.runTick(req.body?.area),
    );

    app.put(
      "/api/v1/dev/surge/override",
      {
        schema: {
          tags: ["dev"],
          summary: "Задать ручной коэффициент surge для конкретной ячейки H3 (тестирование)",
          body: SurgeOverrideBody,
          response: { 200: z.object({ ok: z.literal(true), cell: z.string(), multiplier: z.number() }) },
        },
      },
      async (req) => {
        await surge.setDevOverride(req.body.area, req.body.cell, req.body.multiplier, req.body.ttlS);
        return { ok: true as const, cell: req.body.cell, multiplier: req.body.multiplier };
      },
    );
  }
}
