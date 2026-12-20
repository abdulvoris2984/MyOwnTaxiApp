import {
  AdminDriverTrackQuery,
  AdminDriverTrackResponse,
  AdminForceOfflineBody,
  AdminLiveDriversResponse,
  DriverShiftListResponse,
  DriverStateResponse,
  EndShiftResponse,
  NearbyDriversQuery,
  NearbyDriversResponse,
  StartShiftBody,
  StartShiftResponse,
  TakeoverShiftResponse,
} from "@taxi/contracts";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireFreshRole, createRequireRole, createRequireUser, getAuthUser } from "../identity";
import type { TrackingService } from "./tracking.service";

const DriverIdParams = z.object({ id: z.uuid() });
const ShiftsQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });

export function registerTrackingRoutes(app: App, deps: AppDeps, tracking: TrackingService): void {
  const requireUser = createRequireUser(deps);
  const requireDriver = createRequireRole(deps, "driver");
  const requireAdmin = createRequireFreshRole(deps, "admin");

  // --- Водитель: смены и состояние ---

  app.post(
    "/api/v1/driver/shifts",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["tracking", "driver"],
        summary: "Выйти на линию (открыть смену; идемпотентно по Idempotency-Key)",
        body: StartShiftBody,
        response: { 201: StartShiftResponse },
      },
    },
    async (req, reply) => {
      const actor = getAuthUser(req);
      const idempKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
      const res = await tracking.startShift(actor, req.body, idempKey);
      return reply.code(201).send(res);
    },
  );

  app.post(
    "/api/v1/driver/shifts/current/pause",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["tracking", "driver"],
        summary: "Поставить смену на перерыв (скрыть из индекса свободных машин)",
        response: { 200: DriverStateResponse },
      },
    },
    async (req) => tracking.pauseShift(getAuthUser(req)),
  );

  app.post(
    "/api/v1/driver/shifts/current/resume",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["tracking", "driver"],
        summary: "Вернуться на линию после перерыва",
        response: { 200: DriverStateResponse },
      },
    },
    async (req) => tracking.resumeShift(getAuthUser(req)),
  );

  app.post(
    "/api/v1/driver/shifts/current/end",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["tracking", "driver"],
        summary: "Уйти с линии (закрыть текущую смену)",
        response: { 200: EndShiftResponse },
      },
    },
    async (req) => tracking.endShift(getAuthUser(req).id, "manual"),
  );

  app.post(
    "/api/v1/driver/shifts/current/takeover",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["tracking", "driver"],
        summary: "Перехватить активную смену на новое устройство (старое получит driver.device.replaced)",
        response: { 200: TakeoverShiftResponse },
      },
    },
    async (req) => tracking.takeoverShift(getAuthUser(req)),
  );

  app.get(
    "/api/v1/driver/state",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["tracking", "driver"],
        summary: "Текущее «горячее» состояние водителя на линии",
        response: { 200: DriverStateResponse },
      },
    },
    async (req) => tracking.getDriverState(getAuthUser(req).id),
  );

  app.get(
    "/api/v1/driver/shifts",
    {
      preHandler: requireDriver,
      schema: {
        tags: ["tracking", "driver"],
        summary: "История смен водителя",
        querystring: ShiftsQuery,
        response: { 200: DriverShiftListResponse },
      },
    },
    async (req) => ({ items: await tracking.listShifts(getAuthUser(req).id, req.query.limit) }),
  );

  // --- Пассажир: ближайшие свободные машины (псевдонимы + ETA) ---

  app.get(
    "/api/v1/drivers/nearby",
    {
      preHandler: requireUser,
      schema: {
        tags: ["tracking", "passenger"],
        summary: "Ближайшие свободные машины (псевдонимы) и время подачи ETA через OSRM /table",
        querystring: NearbyDriversQuery,
        response: { 200: NearbyDriversResponse },
      },
    },
    async (req) => {
      const user = getAuthUser(req);
      return tracking.findNearbyDrivers({
        lat: req.query.lat,
        lon: req.query.lon,
        vehicleClass: req.query.class,
        viewerSid: user.sid,
        limit: req.query.limit,
      });
    },
  );

  // --- Админ: живые водители, 3 трека (сырой/Калман/OSRM match), принудительное снятие ---

  app.get(
    "/api/v1/admin/drivers/live",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["admin", "tracking"],
        summary: "Все водители на линии с настоящими id и координатами",
        response: { 200: AdminLiveDriversResponse },
      },
    },
    async () => tracking.getLiveDrivers(),
  );

  app.get(
    "/api/v1/admin/drivers/:id/track",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["admin", "tracking"],
        summary: "Сравнение трёх треков водителя: сырой GPS, фильтр Калмана и OSRM /match",
        params: DriverIdParams,
        querystring: AdminDriverTrackQuery,
        response: { 200: AdminDriverTrackResponse },
      },
    },
    async (req) => {
      const now = deps.clock.now();
      const to = req.query.to ? new Date(req.query.to) : now;
      const from = req.query.from ? new Date(req.query.from) : new Date(to.getTime() - 3600_000);
      return tracking.getDriverTrack({
        driverId: req.params.id,
        from,
        to,
        match: req.query.match,
      });
    },
  );

  app.post(
    "/api/v1/admin/drivers/:id/force-offline",
    {
      preHandler: requireAdmin,
      schema: {
        tags: ["admin", "tracking"],
        summary: "Принудительно снять водителя с линии",
        params: DriverIdParams,
        body: AdminForceOfflineBody.optional(),
        response: { 200: EndShiftResponse },
      },
    },
    async (req) => tracking.endShift(req.params.id, "admin"),
  );
}
