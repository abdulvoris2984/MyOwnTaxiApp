import {
  type AdminDriverDetails,
  type AdminDriverList,
  type DocumentKind,
  type DriverProfile,
  type DriverProfileStatus,
  normalizeUzPlate,
  REQUIRED_DOCUMENT_KINDS,
  type VehicleCreateBody,
  type VehiclePatchBody,
} from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import type { Sql } from "../../platform/db";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import type { AuthUser } from "./access-token";
import { listUserAuthEvents, type RequestMeta, recordAuthEvent } from "./auth-events";
import { hmacSha256, sha256 } from "./crypto";
import { type AllowedMime, detectMimeType, sanitizeDocument } from "./documents";
import { type DriverProfileEvent, EDITABLE_STATUSES, type FsmActor, transition } from "./driver-profile.fsm";
import {
  acceptLatestDocuments,
  bumpVersion,
  decodeCursor,
  encodeCursor,
  findApprovedWithExpiredDocuments,
  findDocumentForAccess,
  findProfile,
  findVehicle,
  hasExpiredDocuments,
  insertDocument,
  insertProfile,
  insertVehicle,
  listDocuments,
  listDriverQueue,
  listVehicles,
  type ProfileRow,
  setCurrentVehicle,
  setCurrentVehicleClass,
  updateProfileFields,
  updateStatusOptimistic,
  updateVehicle,
} from "./drivers.repository";
import { canReadDriverDocument } from "./policies";
import type { LocalFileStorage } from "./storage";
import { findUserById, grantRole, toPublicUser } from "./users.repository";

/**
 * Допуск машины к классу (v1 — правила в коде): максимальный возраст и минимум мест.
 * Итоговый класс подтверждает админ при одобрении.
 */
export const VEHICLE_CLASS_RULES: Readonly<Record<string, { maxAgeYears: number; minSeats: number }>> = {
  econom: { maxAgeYears: 14, minSeats: 4 },
  comfort: { maxAgeYears: 10, minSeats: 4 },
  business: { maxAgeYears: 7, minSeats: 4 },
  xl: { maxAgeYears: 12, minSeats: 6 },
};

export function checkVehicleClass(
  vehicleClass: string,
  year: number,
  seats: number,
  currentYear: number,
): string | null {
  const rule = VEHICLE_CLASS_RULES[vehicleClass];
  if (!rule) return `Неизвестный класс «${vehicleClass}»`;
  if (currentYear - year > rule.maxAgeYears)
    return `Для класса «${vehicleClass}» машина не старше ${rule.maxAgeYears} лет`;
  if (seats < rule.minSeats) return `Для класса «${vehicleClass}» нужно не меньше ${rule.minSeats} мест`;
  return null;
}

/** «Сегодня» по местному времени зоны обслуживания (срок прав истекает по ташкентскому календарю). */
export function localDate(now: Date, timeZone = "Asia/Tashkent"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

type PgError = { code?: string; constraint_name?: string };
const isUniqueViolation = (err: unknown, constraint: string) =>
  (err as PgError)?.code === "23505" && (err as PgError).constraint_name === constraint;

type DriversDeps = Pick<AppDeps, "sql" | "clock" | "log" | "config">;

export type DriverStatusChangedEvent = {
  userId: string;
  status: DriverProfileStatus;
  version: number;
  event: "approve" | "reject" | "suspend" | "reinstate";
  reason?: string | null;
  vehicleClass?: string;
};

export type DriverStatusChangedHook = (ev: DriverStatusChangedEvent) => void | Promise<void>;

export class DriversService {
  private onStatusChanged?: DriverStatusChangedHook;

  constructor(
    private readonly deps: DriversDeps,
    private readonly storage: LocalFileStorage,
  ) {}

  setOnStatusChanged(hook: DriverStatusChangedHook): void {
    this.onStatusChanged = hook;
  }

  private async emitStatusChanged(ev: DriverStatusChangedEvent): Promise<void> {
    if (!this.onStatusChanged) return;
    try {
      await this.onStatusChanged(ev);
    } catch (err) {
      this.deps.log.warn({ err, ev }, "не удалось опубликовать реалтайм-уведомление о статусе водителя");
    }
  }

  async getProfileSummary(userId: string): Promise<{ status: DriverProfileStatus; version: number } | null> {
    const row = await findProfile(this.deps.sql, userId);
    return row ? { status: row.status, version: row.version } : null;
  }

  /** Проверка допуска водителя к выходу на линию для модуля tracking (ADR 0001). */
  async getShiftEligibility(userId: string): Promise<{
    userStatus: string;
    profileStatus: DriverProfileStatus | null;
    currentVehicle: { id: string; vehicleClass: string; status: string } | null;
    hasExpiredDocs: boolean;
  }> {
    const today = localDate(this.deps.clock.now());
    const [user, profile, vehicles, expired] = await Promise.all([
      findUserById(this.deps.sql, userId),
      findProfile(this.deps.sql, userId),
      listVehicles(this.deps.sql, userId),
      hasExpiredDocuments(this.deps.sql, userId, today),
    ]);
    const current = vehicles.find((v) => v.isCurrent) ?? null;
    return {
      userStatus: user?.status ?? "deleted",
      profileStatus: profile?.status ?? null,
      currentVehicle: current ? { id: current.id, vehicleClass: current.vehicleClass, status: current.status } : null,
      hasExpiredDocs: expired,
    };
  }

  /** Снимок водителя и машины для сохранения в заказ при назначении (ADR 0001). */
  async getDriverSnapshotForOrder(userId: string): Promise<{
    firstName: string;
    vehicle: { id: string; make: string; model: string; color: string; plateDisplay: string; vehicleClass: string };
  } | null> {
    const [profile, vehicles] = await Promise.all([
      findProfile(this.deps.sql, userId),
      listVehicles(this.deps.sql, userId),
    ]);
    const current = vehicles.find((v) => v.isCurrent);
    if (profile?.status !== "approved" || !current) return null;
    return {
      firstName: profile.firstName ?? "Водитель",
      vehicle: {
        id: current.id,
        make: current.make,
        model: current.model,
        color: current.color,
        plateDisplay: current.plateDisplay,
        vehicleClass: current.vehicleClass,
      },
    };
  }

  // --- Чтение ---

  private async assemble(sql: Sql, row: ProfileRow): Promise<DriverProfile> {
    const [vehicles, documents] = await Promise.all([listVehicles(sql, row.userId), listDocuments(sql, row.userId)]);
    const today = localDate(this.deps.clock.now());
    const missing: string[] = [];
    if (!row.hasLicenseNumber) missing.push("licenseNumber");
    if (!row.licenseExpiresAt || row.licenseExpiresAt <= today) missing.push("licenseExpiresAt");
    if (!vehicles.some((v) => v.isCurrent)) missing.push("vehicle");
    for (const kind of REQUIRED_DOCUMENT_KINDS) {
      const latest = documents.find((d) => d.kind === kind);
      if (!latest || latest.status === "rejected") missing.push(`document:${kind}`);
    }
    return {
      userId: row.userId,
      status: row.status,
      firstName: row.firstName,
      lastName: row.lastName,
      licenseNumberLast4: row.licenseNumberLast4,
      licenseExpiresAt: row.licenseExpiresAt,
      rejectReason: row.rejectReason,
      reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      vehicles,
      documents,
      missing,
    };
  }

  /** Профиль текущего водителя. Объектная авторизация встроена: ищем строго по actor.id. */
  async getOwnProfile(actor: AuthUser): Promise<DriverProfile> {
    const row = await findProfile(this.deps.sql, actor.id);
    if (!row) throw new DomainError("NOT_FOUND", "Профиль водителя ещё не создан", 404);
    return this.assemble(this.deps.sql, row);
  }

  async getProfileStatus(userId: string): Promise<{ status: DriverProfileStatus; version: number } | null> {
    const row = await findProfile(this.deps.sql, userId);
    return row ? { status: row.status, version: row.version } : null;
  }

  // --- Онбординг водителя ---

  private licenseFields(licenseNumber: string | undefined) {
    if (!licenseNumber) return {};
    return {
      licenseLast4: licenseNumber.slice(-4),
      licenseHash: hmacSha256(this.deps.config.auth.pepper, "license", licenseNumber),
    };
  }

  /** «Стать водителем»: черновик профиля + роль driver (появится в токене после ближайшего refresh). */
  async createProfile(
    actor: AuthUser,
    body: { firstName: string; lastName: string; licenseNumber?: string; licenseExpiresAt?: string },
    ctx: RequestMeta,
  ): Promise<DriverProfile> {
    const now = this.deps.clock.now();
    const lic = this.licenseFields(body.licenseNumber);
    try {
      const created = await insertProfile(this.deps.sql, {
        userId: actor.id,
        firstName: body.firstName,
        lastName: body.lastName,
        licenseLast4: lic.licenseLast4 ?? null,
        licenseHash: lic.licenseHash ?? null,
        licenseExpiresAt: body.licenseExpiresAt ?? null,
        now,
      });
      if (!created) throw new DomainError("DRIVER_PROFILE_EXISTS", "Профиль водителя уже создан", 409);
    } catch (err) {
      if (isUniqueViolation(err, "driver_profiles_license_hash_uk")) {
        throw new DomainError("LICENSE_TAKEN", "Это водительское удостоверение уже зарегистрировано", 409);
      }
      throw err;
    }
    if (await grantRole(this.deps.sql, { userId: actor.id, role: "driver", grantedBy: null, now })) {
      await recordAuthEvent(this.deps.sql, {
        type: "role_granted",
        userId: actor.id,
        meta: { role: "driver" },
        request: ctx,
        at: now,
      });
    }
    return this.getOwnProfile(actor);
  }

  /**
   * Правка разрешена только в draft (и в rejected — тогда профиль сначала возвращается в draft событием edit).
   * На проверке менять нельзя: сначала «отозвать заявку» (withdraw). Каждая правка увеличивает version.
   */
  private async withEditableProfile<T>(
    actor: AuthUser,
    expectedVersion: number | null,
    work: (tx: Sql, row: ProfileRow) => Promise<T>,
  ): Promise<T> {
    const now = this.deps.clock.now();
    return this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;
      const row = await findProfile(q, actor.id, { forUpdate: true });
      if (!row) throw new DomainError("NOT_FOUND", "Профиль водителя ещё не создан", 404);
      if (expectedVersion !== null && row.version !== expectedVersion) {
        throw new DomainError("CONCURRENT_MODIFICATION", "Профиль уже изменён — обновите страницу", 409, {
          currentVersion: row.version,
        });
      }
      if (!EDITABLE_STATUSES.includes(row.status)) {
        throw new DomainError(
          "PROFILE_LOCKED",
          row.status === "pending_review"
            ? "Заявка на проверке — сначала отзовите её"
            : "Профиль одобрен: изменения только через поддержку",
          409,
          { status: row.status },
        );
      }
      if (row.status === "rejected") {
        const to = transition(row.status, "edit", "driver");
        await q`update identity.driver_profiles set status = ${to}, reject_reason = null where user_id = ${actor.id}::uuid`;
        await recordAuthEvent(q, {
          type: "driver_status_changed",
          userId: actor.id,
          meta: { from: row.status, to, event: "edit", actor: "driver", actorId: actor.id },
          at: now,
        });
      }
      const result = await work(q, row);
      await bumpVersion(q, actor.id, now);
      return result;
    });
  }

  async patchProfile(
    actor: AuthUser,
    body: { version: number; firstName?: string; lastName?: string; licenseNumber?: string; licenseExpiresAt?: string },
  ): Promise<DriverProfile> {
    try {
      await this.withEditableProfile(actor, body.version, async (tx) => {
        await updateProfileFields(tx, {
          userId: actor.id,
          firstName: body.firstName,
          lastName: body.lastName,
          licenseExpiresAt: body.licenseExpiresAt,
          ...this.licenseFields(body.licenseNumber),
          now: this.deps.clock.now(),
        });
      });
    } catch (err) {
      if (isUniqueViolation(err, "driver_profiles_license_hash_uk")) {
        throw new DomainError("LICENSE_TAKEN", "Это водительское удостоверение уже зарегистрировано", 409);
      }
      throw err;
    }
    return this.getOwnProfile(actor);
  }

  async addVehicle(actor: AuthUser, body: VehicleCreateBody): Promise<DriverProfile> {
    const plate = normalizeUzPlate(body.plate);
    if (!plate) {
      throw new DomainError("PLATE_INVALID", "Госномер не распознан. Пример: 01 A 123 BC или 01 123 ABC", 400);
    }
    const classError = checkVehicleClass(
      body.requestedClass,
      body.year,
      body.seats,
      this.deps.clock.now().getUTCFullYear(),
    );
    if (classError) throw new DomainError("VEHICLE_CLASS_NOT_ALLOWED", classError, 422);
    try {
      await this.withEditableProfile(actor, null, async (tx) => {
        await insertVehicle(tx, {
          id: newId(),
          driverId: actor.id,
          make: body.make,
          model: body.model,
          color: body.color,
          year: body.year,
          plateNormalized: plate.normalized,
          plateDisplay: plate.display,
          seats: body.seats,
          vehicleClass: body.requestedClass,
          now: this.deps.clock.now(),
        });
      });
    } catch (err) {
      if (isUniqueViolation(err, "vehicles_plate_active_uk")) {
        throw new DomainError("PLATE_TAKEN", `Машина с номером ${plate.display} уже зарегистрирована`, 409);
      }
      throw err;
    }
    return this.getOwnProfile(actor);
  }

  async patchVehicle(actor: AuthUser, vehicleId: string, body: VehiclePatchBody): Promise<DriverProfile> {
    const plate = body.plate === undefined ? null : normalizeUzPlate(body.plate);
    if (body.plate !== undefined && !plate) {
      throw new DomainError("PLATE_INVALID", "Госномер не распознан. Пример: 01 A 123 BC или 01 123 ABC", 400);
    }
    try {
      await this.withEditableProfile(actor, null, async (tx) => {
        const current = await findVehicle(tx, actor.id, vehicleId);
        if (!current) throw new DomainError("NOT_FOUND", "Автомобиль не найден", 404);
        const vehicleClass = body.requestedClass ?? current.vehicleClass;
        const classError = checkVehicleClass(
          vehicleClass,
          body.year ?? current.year,
          body.seats ?? current.seats,
          this.deps.clock.now().getUTCFullYear(),
        );
        if (classError) throw new DomainError("VEHICLE_CLASS_NOT_ALLOWED", classError, 422);
        await updateVehicle(tx, {
          id: vehicleId,
          driverId: actor.id,
          make: body.make,
          model: body.model,
          color: body.color,
          year: body.year,
          seats: body.seats,
          vehicleClass: body.requestedClass,
          plateNormalized: plate?.normalized,
          plateDisplay: plate?.display,
          now: this.deps.clock.now(),
        });
      });
    } catch (err) {
      if (isUniqueViolation(err, "vehicles_plate_active_uk")) {
        throw new DomainError("PLATE_TAKEN", "Машина с таким номером уже зарегистрирована", 409);
      }
      throw err;
    }
    return this.getOwnProfile(actor);
  }

  async makeVehicleCurrent(actor: AuthUser, vehicleId: string): Promise<DriverProfile> {
    await this.withEditableProfile(actor, null, async (tx) => {
      const vehicle = await findVehicle(tx, actor.id, vehicleId);
      if (!vehicle) throw new DomainError("NOT_FOUND", "Автомобиль не найден", 404);
      await setCurrentVehicle(tx, actor.id, vehicleId, this.deps.clock.now());
    });
    return this.getOwnProfile(actor);
  }

  /** Документ: сигнатура → очистка метаданных → случайный ключ на диске → строка в БД. */
  async uploadDocument(
    actor: AuthUser,
    input: { kind: DocumentKind; expiresAt: string | null; content: Buffer },
  ): Promise<DriverProfile["documents"][number]> {
    const mime = detectMimeType(input.content);
    const allowed: readonly AllowedMime[] =
      input.kind === "driver_photo" ? ["image/jpeg", "image/png"] : ["image/jpeg", "image/png", "application/pdf"];
    if (!mime || !allowed.includes(mime)) {
      throw new DomainError(
        "UNSUPPORTED_MEDIA_TYPE",
        "Поддерживаются только JPEG, PNG и PDF (тип проверяется по содержимому)",
        415,
      );
    }
    let clean: Buffer;
    try {
      clean = sanitizeDocument(input.content, mime);
    } catch {
      throw new DomainError("UNSUPPORTED_MEDIA_TYPE", "Файл повреждён", 415);
    }
    // Проверяем, что профиль можно менять, ДО записи файла — чтобы не плодить «сирот» на диске
    const pre = await findProfile(this.deps.sql, actor.id);
    if (!pre) throw new DomainError("NOT_FOUND", "Профиль водителя ещё не создан", 404);

    const storageKey = await this.storage.put(clean);
    const id = newId();
    const now = this.deps.clock.now();
    await this.withEditableProfile(actor, null, async (tx) => {
      await insertDocument(tx, {
        id,
        driverId: actor.id,
        kind: input.kind,
        storageKey,
        mimeType: mime,
        sizeBytes: clean.length,
        sha256: sha256(clean),
        expiresAt: input.expiresAt,
        now,
      });
    });
    return {
      id,
      kind: input.kind,
      mimeType: mime,
      sizeBytes: clean.length,
      status: "uploaded",
      expiresAt: input.expiresAt,
      uploadedAt: now.toISOString(),
    };
  }

  /**
   * Отдать файл документа: только владельцу или админу (роль перепроверяется в БД).
   * Чужой документ → 404 (не 403): не подтверждаем, что документ с таким id существует.
   */
  async readDocumentFile(actor: AuthUser, documentId: string): Promise<{ content: Buffer; mimeType: string }> {
    const doc = await findDocumentForAccess(this.deps.sql, documentId);
    let allowed = doc ? canReadDriverDocument(actor, doc) : false;
    if (doc && allowed && doc.driverId !== actor.id) {
      const fresh = await findUserById(this.deps.sql, actor.id);
      allowed = Boolean(fresh?.roles.includes("admin") && fresh.status === "active");
    }
    if (!doc || !allowed) throw new DomainError("NOT_FOUND", "Документ не найден", 404);
    return { content: await this.storage.get(doc.storageKey), mimeType: doc.mimeType };
  }

  // --- Смена статуса (конечный автомат + оптимистичная блокировка) ---

  private async applyTransition(input: {
    userId: string;
    expectedVersion: number;
    event: DriverProfileEvent;
    actor: FsmActor;
    actorId: string | null;
    reason?: string | null;
    extra?: (tx: Sql, to: DriverProfileStatus) => Promise<void>;
    guard?: (tx: Sql, row: ProfileRow) => Promise<void>;
    request?: RequestMeta;
  }): Promise<DriverProfileStatus> {
    const now = this.deps.clock.now();
    return this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;
      const row = await findProfile(q, input.userId);
      if (!row) throw new DomainError("NOT_FOUND", "Профиль водителя не найден", 404);
      if (row.version !== input.expectedVersion) {
        throw new DomainError("CONCURRENT_MODIFICATION", "Заявку уже изменили — обновите карточку", 409, {
          currentVersion: row.version,
          currentStatus: row.status,
        });
      }
      const to = transition(row.status, input.event, input.actor);
      await input.guard?.(q, row);
      const isReview = input.actor !== "driver";
      const newVersion = await updateStatusOptimistic(q, {
        userId: input.userId,
        from: row.status,
        to,
        expectedVersion: input.expectedVersion,
        now,
        rejectReason: input.reason ?? null,
        reviewedBy: isReview ? input.actorId : undefined,
      });
      if (newVersion === null) {
        throw new DomainError("CONCURRENT_MODIFICATION", "Заявку уже изменили — обновите карточку", 409);
      }
      await input.extra?.(q, to);
      await recordAuthEvent(q, {
        type: "driver_status_changed",
        userId: input.userId,
        meta: {
          from: row.status,
          to,
          event: input.event,
          actor: input.actor,
          actorId: input.actorId,
          ...(input.reason ? { reason: input.reason } : {}),
        },
        request: input.request,
        at: now,
      });
      return to;
    });
  }

  async submit(actor: AuthUser, version: number, ctx: RequestMeta): Promise<DriverProfile> {
    await this.applyTransition({
      userId: actor.id,
      expectedVersion: version,
      event: "submit",
      actor: "driver",
      actorId: actor.id,
      request: ctx,
      guard: async (tx, row) => {
        const profile = await this.assemble(tx, row);
        if (profile.missing.length > 0) {
          throw new DomainError("PROFILE_INCOMPLETE", "Заполните профиль перед отправкой", 422, {
            missing: profile.missing,
          });
        }
      },
    });
    return this.getOwnProfile(actor);
  }

  async withdraw(actor: AuthUser, version: number, ctx: RequestMeta): Promise<DriverProfile> {
    await this.applyTransition({
      userId: actor.id,
      expectedVersion: version,
      event: "withdraw",
      actor: "driver",
      actorId: actor.id,
      request: ctx,
    });
    return this.getOwnProfile(actor);
  }

  // --- Админка ---

  async listQueue(query: { status: DriverProfileStatus; cursor?: string; limit: number }): Promise<AdminDriverList> {
    const cursor = decodeCursor(query.cursor);
    if (query.cursor && !cursor) throw new DomainError("VALIDATION_FAILED", "Неверный курсор", 400);
    const page = await listDriverQueue(this.deps.sql, { status: query.status, cursor, limit: query.limit });
    return { items: page.items, nextCursor: page.next ? encodeCursor(page.next.updatedAt, page.next.userId) : null };
  }

  async getDetails(userId: string): Promise<AdminDriverDetails> {
    const [row, user] = await Promise.all([findProfile(this.deps.sql, userId), findUserById(this.deps.sql, userId)]);
    if (!row || !user) throw new DomainError("NOT_FOUND", "Водитель не найден", 404);
    const [profile, events] = await Promise.all([
      this.assemble(this.deps.sql, row),
      listUserAuthEvents(this.deps.sql, userId, 30),
    ]);
    return { profile, user: { ...toPublicUser(user), status: user.status }, events };
  }

  async approve(admin: AuthUser, userId: string, body: { version: number; vehicleClass: string }, ctx: RequestMeta) {
    const now = this.deps.clock.now();
    await this.applyTransition({
      userId,
      expectedVersion: body.version,
      event: "approve",
      actor: "admin",
      actorId: admin.id,
      request: ctx,
      guard: async (tx) => {
        const current = (await listVehicles(tx, userId)).find((v) => v.isCurrent);
        if (!current) throw new DomainError("PROFILE_INCOMPLETE", "У водителя нет текущего автомобиля", 422);
        const err = checkVehicleClass(body.vehicleClass, current.year, current.seats, now.getUTCFullYear());
        if (err) throw new DomainError("VEHICLE_CLASS_NOT_ALLOWED", err, 422);
      },
      extra: async (tx) => {
        await setCurrentVehicleClass(tx, userId, body.vehicleClass, now);
        await acceptLatestDocuments(tx, userId, now);
      },
    });
    const details = await this.getDetails(userId);
    await this.emitStatusChanged({
      userId,
      status: details.profile.status,
      version: details.profile.version,
      event: "approve",
      vehicleClass: body.vehicleClass,
    });
    return details;
  }

  async reject(admin: AuthUser, userId: string, body: { version: number; reason: string }, ctx: RequestMeta) {
    await this.applyTransition({
      userId,
      expectedVersion: body.version,
      event: "reject",
      actor: "admin",
      actorId: admin.id,
      reason: body.reason,
      request: ctx,
    });
    const details = await this.getDetails(userId);
    await this.emitStatusChanged({
      userId,
      status: details.profile.status,
      version: details.profile.version,
      event: "reject",
      reason: body.reason,
    });
    return details;
  }

  async suspend(admin: AuthUser, userId: string, body: { version: number; reason?: string }, ctx: RequestMeta) {
    await this.applyTransition({
      userId,
      expectedVersion: body.version,
      event: "suspend",
      actor: "admin",
      actorId: admin.id,
      reason: body.reason ?? null,
      request: ctx,
    });
    const details = await this.getDetails(userId);
    await this.emitStatusChanged({
      userId,
      status: details.profile.status,
      version: details.profile.version,
      event: "suspend",
      reason: body.reason ?? null,
    });
    return details;
  }

  async reinstate(admin: AuthUser, userId: string, body: { version: number; reason?: string }, ctx: RequestMeta) {
    const today = localDate(this.deps.clock.now());
    await this.applyTransition({
      userId,
      expectedVersion: body.version,
      event: "reinstate",
      actor: "admin",
      actorId: admin.id,
      reason: body.reason ?? null,
      request: ctx,
      guard: async (tx) => {
        if (await hasExpiredDocuments(tx, userId, today)) {
          throw new DomainError("PROFILE_INCOMPLETE", "Документы водителя просрочены — восстановить нельзя", 422);
        }
      },
    });
    const details = await this.getDetails(userId);
    await this.emitStatusChanged({
      userId,
      status: details.profile.status,
      version: details.profile.version,
      event: "reinstate",
      reason: body.reason ?? null,
    });
    return details;
  }

  /** Фоновая задача: одобренные водители с просроченными документами → suspended (actor = system). */
  async suspendExpired(): Promise<number> {
    const today = localDate(this.deps.clock.now());
    const candidates = await findApprovedWithExpiredDocuments(this.deps.sql, today);
    let suspended = 0;
    for (const c of candidates) {
      try {
        await this.applyTransition({
          userId: c.userId,
          expectedVersion: c.version,
          event: "suspend",
          actor: "system",
          actorId: null,
          reason: "Истёк срок действия документов",
        });
        suspended++;
      } catch (err) {
        // Профиль успел измениться — подхватим на следующем запуске
        this.deps.log.warn({ userId: c.userId, err: (err as Error).message }, "не удалось приостановить водителя");
      }
    }
    return suspended;
  }
}
