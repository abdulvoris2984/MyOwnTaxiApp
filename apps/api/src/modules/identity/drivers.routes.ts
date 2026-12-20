import {
  AdminApproveBody,
  AdminBlockBody,
  AdminBlockResponse,
  AdminDriverDetails,
  AdminDriverList,
  AdminDriverListQuery,
  AdminRejectBody,
  AdminStatusChangeBody,
  AdminUserIdParams,
  DocumentIdParams,
  DocumentKind,
  DriverDocument,
  DriverProfile,
  DriverProfileCreateBody,
  DriverProfilePatchBody,
  VehicleCreateBody,
  VehicleIdParams,
  VehiclePatchBody,
  VersionBody,
} from "@taxi/contracts";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import type { App } from "../../platform/http";
import type { DriversService } from "./drivers.service";
import { createRequireFreshRole, createRequirePermission, createRequireUser, getAuthUser } from "./guards";
import { requestMeta } from "./http-helpers";

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

const UploadFields = z.object({
  kind: DocumentKind,
  expiresAt: z.iso.date().optional(),
});

/** Ошибки @fastify/multipart → наши коды. */
function mapMultipartError(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === "FST_REQ_FILE_TOO_LARGE") {
    throw new DomainError("PAYLOAD_TOO_LARGE", "Файл больше 5 МБ", 413, { maxBytes: MAX_DOCUMENT_BYTES });
  }
  if (code === "FST_FILES_LIMIT" || code === "FST_PARTS_LIMIT" || code === "FST_FIELDS_LIMIT") {
    throw new DomainError("VALIDATION_FAILED", "Можно загрузить только один файл за раз", 400);
  }
  throw err;
}

export function registerDriverRoutes(app: App, deps: AppDeps, drivers: DriversService): void {
  const requireUser = createRequireUser(deps);
  // Профиль, машины, документы — право driver:profile (роль driver появляется после POST /driver/profile + refresh)
  const requireDriver = createRequirePermission(deps, "driver:profile");

  app.post(
    "/api/v1/driver/profile",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["driver"],
        summary: "Стать водителем: черновик профиля + роль driver (обновите токен через /auth/refresh)",
        body: DriverProfileCreateBody,
        response: { 201: DriverProfile },
      },
    },
    async (request, reply) => {
      const profile = await drivers.createProfile(getAuthUser(request), request.body, requestMeta(request));
      return reply.status(201).send(profile);
    },
  );

  app.get(
    "/api/v1/driver/profile",
    {
      preHandler: [requireDriver],
      schema: {
        tags: ["driver"],
        summary: "Мой профиль водителя: машины, документы, чего не хватает",
        response: { 200: DriverProfile },
      },
    },
    async (request) => drivers.getOwnProfile(getAuthUser(request)),
  );

  app.patch(
    "/api/v1/driver/profile",
    {
      preHandler: [requireDriver],
      schema: {
        tags: ["driver"],
        summary: "Изменить профиль (только draft/rejected; version — оптимистичная блокировка)",
        body: DriverProfilePatchBody,
        response: { 200: DriverProfile },
      },
    },
    async (request) => drivers.patchProfile(getAuthUser(request), request.body),
  );

  app.post(
    "/api/v1/driver/profile/submit",
    {
      preHandler: [requireDriver],
      schema: {
        tags: ["driver"],
        summary: "Отправить на проверку (draft → pending_review)",
        body: VersionBody,
        response: { 200: DriverProfile },
      },
    },
    async (request) => drivers.submit(getAuthUser(request), request.body.version, requestMeta(request)),
  );

  app.post(
    "/api/v1/driver/profile/withdraw",
    {
      preHandler: [requireDriver],
      schema: {
        tags: ["driver"],
        summary: "Отозвать заявку (pending_review → draft)",
        body: VersionBody,
        response: { 200: DriverProfile },
      },
    },
    async (request) => drivers.withdraw(getAuthUser(request), request.body.version, requestMeta(request)),
  );

  app.post(
    "/api/v1/driver/vehicles",
    {
      preHandler: [requireDriver],
      schema: {
        tags: ["driver"],
        summary: "Добавить машину (госномер Узбекистана нормализуется: 01 A 123 BC)",
        body: VehicleCreateBody,
        response: { 201: DriverProfile },
      },
    },
    async (request, reply) => reply.status(201).send(await drivers.addVehicle(getAuthUser(request), request.body)),
  );

  app.patch(
    "/api/v1/driver/vehicles/:id",
    {
      preHandler: [requireDriver],
      schema: {
        tags: ["driver"],
        summary: "Изменить машину",
        params: VehicleIdParams,
        body: VehiclePatchBody,
        response: { 200: DriverProfile },
      },
    },
    async (request) => drivers.patchVehicle(getAuthUser(request), request.params.id, request.body),
  );

  app.post(
    "/api/v1/driver/vehicles/:id/make-current",
    {
      preHandler: [requireDriver],
      schema: {
        tags: ["driver"],
        summary: "Сделать машину текущей",
        params: VehicleIdParams,
        response: { 200: DriverProfile },
      },
    },
    async (request) => drivers.makeVehicleCurrent(getAuthUser(request), request.params.id),
  );

  app.post(
    "/api/v1/driver/documents",
    {
      preHandler: [requireDriver],
      schema: {
        tags: ["driver"],
        summary: "Загрузить документ (multipart: kind, expiresAt?, file; ≤ 5 МБ; JPEG/PNG/PDF по сигнатуре)",
        consumes: ["multipart/form-data"],
        response: { 201: DriverDocument },
      },
    },
    async (request, reply) => {
      if (!request.isMultipart()) {
        throw new DomainError("UNSUPPORTED_MEDIA_TYPE", "Ожидается multipart/form-data", 415);
      }
      const fields: Record<string, string> = {};
      let content: Buffer | null = null;
      try {
        for await (const part of request.parts()) {
          if (part.type === "file") {
            if (content) throw new DomainError("VALIDATION_FAILED", "Можно загрузить только один файл за раз", 400);
            // Имя файла и Content-Type от клиента игнорируем: тип определим по содержимому
            content = await part.toBuffer();
          } else if (typeof part.value === "string") {
            fields[part.fieldname] = part.value;
          }
        }
      } catch (err) {
        if (err instanceof DomainError) throw err;
        mapMultipartError(err);
      }
      if (!content || content.length === 0) throw new DomainError("VALIDATION_FAILED", "Нет файла в поле file", 400);
      const parsed = UploadFields.safeParse(fields);
      if (!parsed.success) {
        throw new DomainError(
          "VALIDATION_FAILED",
          "Неверные поля формы",
          400,
          parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        );
      }
      const doc = await drivers.uploadDocument(getAuthUser(request), {
        kind: parsed.data.kind,
        expiresAt: parsed.data.expiresAt ?? null,
        content,
      });
      return reply.status(201).send(doc);
    },
  );

  app.get(
    "/api/v1/driver/documents/:id/file",
    {
      // Только аутентификация: владелец-водитель или админ. Объектную проверку делает сервис (чужое → 404)
      preHandler: [requireUser],
      schema: {
        tags: ["driver"],
        summary: "Файл документа (владелец или админ; чужой → 404)",
        params: DocumentIdParams,
      },
    },
    async (request, reply) => {
      const file = await drivers.readDocumentFile(getAuthUser(request), request.params.id);
      return reply
        .header("content-type", file.mimeType)
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", "inline")
        .send(file.content);
    },
  );
}

/**
 * Админка — отдельный инкапсулированный плагин Fastify: хук проверки роли висит на ВСЕХ его маршрутах,
 * поэтому новый админский эндпоинт нельзя «забыть» защитить (BFLA). Роль перепроверяется в БД.
 */
export async function registerAdminRoutes(app: App, deps: AppDeps, drivers: DriversService): Promise<void> {
  const auth = deps.auth;
  if (!auth) throw new Error("deps.auth не создан");
  const requireAdmin = createRequireFreshRole(deps, "admin");

  await app.register(async (plugin) => {
    const admin = plugin.withTypeProvider<ZodTypeProvider>();
    // onRequest — до разбора тела: без прав запрос отклоняется раньше, чем проверяется его содержимое
    admin.addHook("onRequest", requireAdmin);

    admin.get(
      "/api/v1/admin/drivers",
      {
        schema: {
          tags: ["admin"],
          summary: "Очередь заявок водителей (пагинация курсором)",
          querystring: AdminDriverListQuery,
          response: { 200: AdminDriverList },
        },
      },
      async (request) => drivers.listQueue(request.query),
    );

    admin.get(
      "/api/v1/admin/drivers/:userId",
      {
        schema: {
          tags: ["admin"],
          summary: "Карточка водителя: профиль, машины, документы, журнал событий",
          params: AdminUserIdParams,
          response: { 200: AdminDriverDetails },
        },
      },
      async (request) => drivers.getDetails(request.params.userId),
    );

    admin.post(
      "/api/v1/admin/drivers/:userId/approve",
      {
        schema: {
          tags: ["admin"],
          summary: "Одобрить (version обязателен)",
          params: AdminUserIdParams,
          body: AdminApproveBody,
          response: { 200: AdminDriverDetails },
        },
      },
      async (request) =>
        drivers.approve(getAuthUser(request), request.params.userId, request.body, requestMeta(request)),
    );

    admin.post(
      "/api/v1/admin/drivers/:userId/reject",
      {
        schema: {
          tags: ["admin"],
          summary: "Отклонить с причиной",
          params: AdminUserIdParams,
          body: AdminRejectBody,
          response: { 200: AdminDriverDetails },
        },
      },
      async (request) =>
        drivers.reject(getAuthUser(request), request.params.userId, request.body, requestMeta(request)),
    );

    admin.post(
      "/api/v1/admin/drivers/:userId/suspend",
      {
        schema: {
          tags: ["admin"],
          summary: "Приостановить",
          params: AdminUserIdParams,
          body: AdminStatusChangeBody,
          response: { 200: AdminDriverDetails },
        },
      },
      async (request) =>
        drivers.suspend(getAuthUser(request), request.params.userId, request.body, requestMeta(request)),
    );

    admin.post(
      "/api/v1/admin/drivers/:userId/reinstate",
      {
        schema: {
          tags: ["admin"],
          summary: "Восстановить",
          params: AdminUserIdParams,
          body: AdminStatusChangeBody,
          response: { 200: AdminDriverDetails },
        },
      },
      async (request) =>
        drivers.reinstate(getAuthUser(request), request.params.userId, request.body, requestMeta(request)),
    );

    admin.post(
      "/api/v1/admin/users/:userId/block",
      {
        schema: {
          tags: ["admin"],
          summary: "Заблокировать пользователя: все его сессии отзываются сразу",
          params: AdminUserIdParams,
          body: AdminBlockBody,
          response: { 200: AdminBlockResponse },
        },
      },
      async (request) =>
        auth.blockUser(getAuthUser(request), request.params.userId, request.body.reason, requestMeta(request)),
    );

    admin.post(
      "/api/v1/admin/users/:userId/unblock",
      {
        schema: {
          tags: ["admin"],
          summary: "Разблокировать пользователя",
          params: AdminUserIdParams,
          response: { 200: AdminBlockResponse },
        },
      },
      async (request) => auth.unblockUser(getAuthUser(request), request.params.userId, requestMeta(request)),
    );
  });
}
