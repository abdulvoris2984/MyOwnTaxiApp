import { createHmac } from "node:crypto";
import {
  type AdminDriverTrackResponse,
  type AdminLiveDriver,
  type AdminLiveDriversResponse,
  type DevTrackingStatsResponse,
  type DriverAvailabilityStatus,
  DriverLocationUpdatePayload,
  type DriverShiftItem,
  type DriverStateResponse,
  type EndShiftResponse,
  LOCATION_FLAGS,
  type LocationRejectReason,
  MapViewportSetCommand,
  type NearbyCar,
  type NearbyDriversResponse,
  type ShiftEndReason,
  type StartShiftBody,
  type StartShiftResponse,
  type TakeoverShiftResponse,
} from "@taxi/contracts";
import {
  bboxToH3CellsWithHalo,
  decodePolyline,
  GpsKalmanFilter,
  H3_AUTOCOMPLETE_BIAS_RES,
  H3_DRIVER_CELL_RES,
  H3_VIEWPORT_RES,
  h3ParentCell,
  haversineMeters,
  initialBearing,
  isPointInMultiPolygon,
  pointToH3Cell,
} from "@taxi/geo";
import type { Socket } from "socket.io";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import { withLease } from "../../platform/jobs/lease";
import { getServiceAreas } from "../geo";
import type { AuthUser, DriversService } from "../identity";
import type { RealtimeService } from "../realtime";
import type { RoutingService } from "../routing";
import { LocationHistoryWriter, maintainLocationPartitions } from "./history";
import {
  cellR9Key,
  driverDeviceKey,
  driverStateKey,
  etaNearbyCacheKey,
  geoAvailKey,
  geoOnlineKey,
  lastSeenKey,
  runTransitionStatusLua,
  runUpdateLocationLua,
} from "./lua";
import {
  closeShift,
  findOpenShift,
  insertShift,
  listDriverShifts,
  loadDriverTrackPoints,
  recordStatusEvent,
  updateShiftDeviceSession,
} from "./shifts.repository";

const STALE_AFTER_MS = 30_000;
const STALE_END_SHIFT_MS = 5 * 60_000;
const MAX_ACCURACY_M = 100;
const MAX_SPEED_MPS = 70; // ~252 км/ч — порог телепорта
const FUTURE_TS_TOLERANCE_MS = 5_000;
const LATE_POINT_THRESHOLD_MS = 60_000;
const DEFAULT_SEND_INTERVAL_MS = 3_000;
const STANDSTILL_SEND_INTERVAL_MS = 10_000;
const ETA_CACHE_TTL_S = 10;

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

type HotDriverState = {
  status: DriverAvailabilityStatus;
  area: string;
  vehicleClass: string;
  vehicleId: string;
  shiftId: string;
  deviceSessionId: string;
  orderId: string | null;
  lat: number;
  lon: number;
  accuracyM: number;
  speedMps: number;
  headingDeg: number;
  deviceTsMs: number;
  receivedAtMs: number;
  cellR9: string;
  startedAt: string;
};

type BatchCarEntry = {
  driverId: string;
  lat: number;
  lon: number;
  bearing: number;
  speedMps: number;
  vehicleClass: string;
  ts: number;
  cellR8: string;
};

function parseHotState(raw: Record<string, string>): HotDriverState | null {
  if (!raw.status || !raw.shiftId) return null;
  return {
    status: raw.status as DriverAvailabilityStatus,
    area: raw.area || "tas",
    vehicleClass: raw.vehicleClass || "econom",
    vehicleId: raw.vehicleId || "",
    shiftId: raw.shiftId,
    deviceSessionId: raw.deviceSessionId || "",
    orderId: raw.orderId || null,
    lat: Number(raw.lat ?? 0),
    lon: Number(raw.lon ?? 0),
    accuracyM: Number(raw.accuracyM ?? 15),
    speedMps: Number(raw.speedMps ?? 0),
    headingDeg: Number(raw.headingDeg ?? 0),
    deviceTsMs: Number(raw.deviceTsMs ?? 0),
    receivedAtMs: Number(raw.receivedAtMs ?? 0),
    cellR9: raw.cellR9 || "",
    startedAt: raw.startedAt || new Date().toISOString(),
  };
}

/**
 * Модуль трекинга водителей (Фаза 6):
 * - смены в PostgreSQL (не более одной открытой смены — partial unique index);
 * - конвейер приёма GPS (gating accuracy/teleport, детекция стоянки, фильтр Калмана, Lua GEO + H3 r9);
 * - самовосстановление «горячего» состояния из PostgreSQL после очистки Redis;
 * - подписки пассажира по видимой области (H3 r8 + gridDisk(1)) и склейка (conflation) раз в 1 с;
 * - псевдонимизация машин (HMAC(secret, viewerSid + ":" + driverId)) и ETA через OSRM /table;
 * - пакетный буфер истории в партиционированную таблицу + уборщик протухших (stale 30 с → offline 5 мин).
 */
export class TrackingService {
  private readonly history: LocationHistoryWriter;
  private readonly kalmanByDriver = new Map<string, GpsKalmanFilter>();
  private readonly lastAcceptedByDriver = new Map<
    string,
    { lat: number; lon: number; tsMs: number; headingDeg: number }
  >();
  private readonly viewportSockets = new Map<
    string,
    { socket: Socket; viewerSid: string; cellsR8: Set<string>; mode: "cars" | "density" }
  >();
  private readonly dirtyByCellR8 = new Map<string, { updates: Map<string, BatchCarEntry>; removed: Set<string> }>();
  private readonly lastCellR8ByDriver = new Map<string, string>();
  private realtime: RealtimeService | null = null;
  private batchTimer: ReturnType<typeof setInterval> | null = null;
  private densityTimer: ReturnType<typeof setInterval> | null = null;
  private staleTimer: ReturnType<typeof setInterval> | null = null;
  private shiftEndedHooks: Array<(driverId: string, reason: ShiftEndReason) => void | Promise<void>> = [];
  private locationAcceptedHooks: Array<
    (ev: {
      driverId: string;
      orderId: string;
      lat: number;
      lon: number;
      accuracyM: number;
      speedMps: number;
      headingDeg: number;
      at: Date;
    }) => void | Promise<void>
  > = [];

  // Скользящие метрики для /dev/tracking/stats
  private statsWindowStartMs = Date.now();
  private updatesCount = 0;
  private rejectedCounts = { teleport: 0, outOfOrder: 0, lowAccuracy: 0, deviceNotActive: 0 };
  private luaSamplesMs: number[] = [];

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">,
    private readonly drivers: DriversService,
    private readonly routing: RoutingService,
  ) {
    this.history = new LocationHistoryWriter(deps.sql, deps.log);
  }

  onShiftEnded(hook: (driverId: string, reason: ShiftEndReason) => void | Promise<void>): void {
    this.shiftEndedHooks.push(hook);
  }

  onLocationAccepted(
    hook: (ev: {
      driverId: string;
      orderId: string;
      lat: number;
      lon: number;
      accuracyM: number;
      speedMps: number;
      headingDeg: number;
      at: Date;
    }) => void | Promise<void>,
  ): void {
    this.locationAcceptedHooks.push(hook);
  }

  private pseudonym(viewerSid: string, driverId: string): string {
    return createHmac("sha256", this.deps.config.auth.pepper)
      .update(`${viewerSid}:${driverId}`)
      .digest("base64url")
      .slice(0, 12);
  }

  private getKalman(driverId: string): GpsKalmanFilter {
    let f = this.kalmanByDriver.get(driverId);
    if (!f) {
      f = new GpsKalmanFilter({ processAccelSigmaMps2: 2.0 });
      this.kalmanByDriver.set(driverId, f);
    }
    return f;
  }

  private noteLuaLatency(ms: number): void {
    this.luaSamplesMs.push(ms);
    if (this.luaSamplesMs.length > 200) this.luaSamplesMs.shift();
  }

  private markCellDirty(car: BatchCarEntry): void {
    const prevCell = this.lastCellR8ByDriver.get(car.driverId);
    if (prevCell && prevCell !== car.cellR8) {
      let prevBucket = this.dirtyByCellR8.get(prevCell);
      if (!prevBucket) {
        prevBucket = { updates: new Map(), removed: new Set() };
        this.dirtyByCellR8.set(prevCell, prevBucket);
      }
      prevBucket.updates.delete(car.driverId);
      prevBucket.removed.add(car.driverId);
    }
    this.lastCellR8ByDriver.set(car.driverId, car.cellR8);

    let bucket = this.dirtyByCellR8.get(car.cellR8);
    if (!bucket) {
      bucket = { updates: new Map(), removed: new Set() };
      this.dirtyByCellR8.set(car.cellR8, bucket);
    }
    bucket.removed.delete(car.driverId);
    bucket.updates.set(car.driverId, car);
  }

  private markDriverRemovedFromCells(driverId: string): void {
    const prevCell = this.lastCellR8ByDriver.get(driverId);
    if (!prevCell) return;
    this.lastCellR8ByDriver.delete(driverId);
    let bucket = this.dirtyByCellR8.get(prevCell);
    if (!bucket) {
      bucket = { updates: new Map(), removed: new Set() };
      this.dirtyByCellR8.set(prevCell, bucket);
    }
    bucket.updates.delete(driverId);
    bucket.removed.add(driverId);
  }

  // --- Смены и жизненный цикл доступности ---

  async startShift(actor: AuthUser, body: StartShiftBody, idempotencyKey?: string): Promise<StartShiftResponse> {
    if (idempotencyKey) {
      const cached = await this.deps.redis.get(`idemp:shift:${actor.id}:${idempotencyKey}`);
      if (cached) {
        return JSON.parse(cached) as StartShiftResponse;
      }
    }

    const now = this.deps.clock.now();
    const deviceTs = new Date(body.location.deviceTs);
    if (now.getTime() - deviceTs.getTime() > STALE_AFTER_MS) {
      throw new DomainError("LOCATION_TOO_OLD", "Координаты устарели (> 30 с) — обновите GPS", 422);
    }

    const eligibility = await this.drivers.getShiftEligibility(actor.id);
    if (eligibility.userStatus !== "active") {
      throw new DomainError("USER_BLOCKED", "Аккаунт заблокирован", 403);
    }
    if (eligibility.profileStatus !== "approved") {
      throw new DomainError("DRIVER_NOT_APPROVED", "Выйти на линию можно только после одобрения профиля", 403);
    }
    if (eligibility.currentVehicle?.status !== "active") {
      throw new DomainError("NO_CURRENT_VEHICLE", "Нет активного автомобиля в профиле", 409);
    }
    if (eligibility.hasExpiredDocs) {
      throw new DomainError("DOCUMENTS_EXPIRED", "Срок действия документов истёк — обновите их перед сменой", 409);
    }
    if (body.vehicleId && body.vehicleId !== eligibility.currentVehicle.id) {
      throw new DomainError("NO_CURRENT_VEHICLE", "Указанный автомобиль не является текущим активным", 409);
    }

    const { body: areas } = await getServiceAreas(this.deps);
    const area = areas.features.find((a) =>
      isPointInMultiPolygon({ lat: body.location.lat, lon: body.location.lon }, a.geometry.coordinates),
    );
    if (!area) {
      throw new DomainError("OUTSIDE_SERVICE_AREA", "Вы находитесь за пределами зоны обслуживания Ташкента", 422);
    }

    const shiftId = newId();
    const deviceSessionId = newId();
    const vehicle = eligibility.currentVehicle;

    await this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as typeof this.deps.sql;
      const existing = await findOpenShift(q, actor.id);
      if (existing) {
        await closeShift(q, { shiftId: existing.id, endReason: "recovered", now });
        await recordStatusEvent(q, {
          driverId: actor.id,
          shiftId: existing.id,
          fromStatus: "online",
          toStatus: "offline",
          reason: "recovered",
          at: now,
        });
      }
      await insertShift(q, {
        id: shiftId,
        driverId: actor.id,
        vehicleId: vehicle.id,
        vehicleClass: vehicle.vehicleClass,
        serviceAreaId: area.id,
        deviceSessionId,
        lat: body.location.lat,
        lon: body.location.lon,
        now,
      });
      await recordStatusEvent(q, {
        driverId: actor.id,
        shiftId,
        fromStatus: "offline",
        toStatus: "online",
        reason: "manual",
        at: now,
      });
    });

    await this.writeInitialHotState({
      driverId: actor.id,
      areaCode: area.properties.code,
      vehicleId: vehicle.id,
      vehicleClass: vehicle.vehicleClass,
      shiftId,
      deviceSessionId,
      lat: body.location.lat,
      lon: body.location.lon,
      accuracyM: body.location.accuracyM,
      now,
      startedAt: now,
    });

    const response: StartShiftResponse = {
      shiftId,
      deviceSessionId,
      status: "online",
      vehicleId: vehicle.id,
      vehicleClass: vehicle.vehicleClass,
      sendIntervalMs: DEFAULT_SEND_INTERVAL_MS,
      startedAt: now.toISOString(),
    };

    if (idempotencyKey) {
      await this.deps.redis.set(`idemp:shift:${actor.id}:${idempotencyKey}`, JSON.stringify(response), "EX", 300);
    }

    await this.realtime?.publishToUser("driver", actor.id, "driver.status.changed", {
      status: "online",
      reason: "manual",
      shiftId,
      at: now.toISOString(),
    });

    return response;
  }

  private async writeInitialHotState(input: {
    driverId: string;
    areaCode: string;
    vehicleId: string;
    vehicleClass: string;
    shiftId: string;
    deviceSessionId: string;
    lat: number;
    lon: number;
    accuracyM: number;
    now: Date;
    startedAt: Date;
    initialDeviceTsMs?: number;
  }): Promise<void> {
    const cellR9 = pointToH3Cell({ lat: input.lat, lon: input.lon }, H3_DRIVER_CELL_RES);
    const cellR8 = h3ParentCell(cellR9, H3_VIEWPORT_RES);
    const nowMs = input.now.getTime();

    const multi = this.deps.redis.multi();
    multi.hset(driverStateKey(input.driverId), {
      status: "online",
      area: input.areaCode,
      vehicleClass: input.vehicleClass,
      vehicleId: input.vehicleId,
      shiftId: input.shiftId,
      deviceSessionId: input.deviceSessionId,
      lat: String(input.lat),
      lon: String(input.lon),
      accuracyM: String(input.accuracyM),
      speedMps: "0",
      headingDeg: "0",
      deviceTsMs: String(input.initialDeviceTsMs ?? nowMs),
      receivedAtMs: String(nowMs),
      cellR9,
      lastSeq: "0",
      startedAt: input.startedAt.toISOString(),
    });
    multi.expire(driverStateKey(input.driverId), 86_400);
    multi.set(driverDeviceKey(input.driverId), input.deviceSessionId, "EX", 86_400);
    multi.geoadd(geoOnlineKey(input.areaCode), input.lon, input.lat, input.driverId);
    multi.geoadd(geoAvailKey(input.areaCode, input.vehicleClass), input.lon, input.lat, input.driverId);
    multi.sadd(cellR9Key(cellR9), input.driverId);
    multi.zadd(lastSeenKey(input.areaCode), nowMs, input.driverId);
    await multi.exec();

    this.getKalman(input.driverId).reset();
    this.lastAcceptedByDriver.set(input.driverId, { lat: input.lat, lon: input.lon, tsMs: nowMs, headingDeg: 0 });
    this.markCellDirty({
      driverId: input.driverId,
      lat: input.lat,
      lon: input.lon,
      bearing: 0,
      speedMps: 0,
      vehicleClass: input.vehicleClass,
      ts: nowMs,
      cellR8,
    });
  }

  async pauseShift(actor: AuthUser): Promise<DriverStateResponse> {
    const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(actor.id)));
    if (state?.status !== "online") {
      throw new DomainError("INVALID_STATE_TRANSITION", "Перерыв доступен только в статусе «на линии»", 409);
    }
    const now = this.deps.clock.now();
    const res = await runTransitionStatusLua(this.deps.redis, {
      driverId: actor.id,
      area: state.area,
      vehicleClass: state.vehicleClass,
      expectedStatus: "online",
      nextStatus: "paused",
      nowMs: now.getTime(),
    });
    if (!res.ok) throw new DomainError("CONCURRENT_MODIFICATION", "Статус водителя изменился", 409);

    this.markDriverRemovedFromCells(actor.id);
    await recordStatusEvent(this.deps.sql, {
      driverId: actor.id,
      shiftId: state.shiftId,
      fromStatus: "online",
      toStatus: "paused",
      reason: "manual",
      at: now,
    });
    await this.realtime?.publishToUser("driver", actor.id, "driver.status.changed", {
      status: "paused",
      reason: "manual",
      shiftId: state.shiftId,
      at: now.toISOString(),
    });
    return this.getDriverState(actor.id);
  }

  async resumeShift(actor: AuthUser): Promise<DriverStateResponse> {
    const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(actor.id)));
    if (state?.status !== "paused") {
      throw new DomainError("INVALID_STATE_TRANSITION", "Продолжить можно только из статуса «перерыв»", 409);
    }
    const now = this.deps.clock.now();
    const res = await runTransitionStatusLua(this.deps.redis, {
      driverId: actor.id,
      area: state.area,
      vehicleClass: state.vehicleClass,
      expectedStatus: "paused",
      nextStatus: "online",
      nowMs: now.getTime(),
    });
    if (!res.ok) throw new DomainError("CONCURRENT_MODIFICATION", "Статус водителя изменился", 409);

    if (state.cellR9) {
      this.markCellDirty({
        driverId: actor.id,
        lat: state.lat,
        lon: state.lon,
        bearing: state.headingDeg,
        speedMps: state.speedMps,
        vehicleClass: state.vehicleClass,
        ts: now.getTime(),
        cellR8: h3ParentCell(state.cellR9, H3_VIEWPORT_RES),
      });
    }
    await recordStatusEvent(this.deps.sql, {
      driverId: actor.id,
      shiftId: state.shiftId,
      fromStatus: "paused",
      toStatus: "online",
      reason: "resumed",
      at: now,
    });
    await this.realtime?.publishToUser("driver", actor.id, "driver.status.changed", {
      status: "online",
      reason: "resumed",
      shiftId: state.shiftId,
      at: now.toISOString(),
    });
    return this.getDriverState(actor.id);
  }

  async endShift(driverId: string, endReason: ShiftEndReason = "manual"): Promise<EndShiftResponse> {
    const now = this.deps.clock.now();
    const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(driverId)));
    const open = await findOpenShift(this.deps.sql, driverId);
    if (!open) {
      throw new DomainError("NOT_FOUND", "Активная смена не найдена", 404);
    }

    const closed = await this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as typeof this.deps.sql;
      const res = await closeShift(q, {
        shiftId: open.id,
        endReason,
        endLat: state?.lat ?? null,
        endLon: state?.lon ?? null,
        now,
      });
      await recordStatusEvent(q, {
        driverId,
        shiftId: open.id,
        fromStatus: state?.status ?? "online",
        toStatus: "offline",
        reason: endReason,
        at: now,
      });
      return res;
    });

    await runTransitionStatusLua(this.deps.redis, {
      driverId,
      area: state?.area ?? this.deps.config.serviceArea,
      vehicleClass: state?.vehicleClass ?? open.vehicleClass,
      expectedStatus: null,
      nextStatus: "offline",
      nowMs: now.getTime(),
    });
    this.markDriverRemovedFromCells(driverId);
    this.kalmanByDriver.delete(driverId);
    this.lastAcceptedByDriver.delete(driverId);

    await this.realtime?.publishToUser("driver", driverId, "driver.status.changed", {
      status: "offline",
      reason: endReason,
      shiftId: open.id,
      at: now.toISOString(),
    });

    for (const hook of this.shiftEndedHooks) {
      await Promise.resolve(hook(driverId, endReason)).catch((err) =>
        this.deps.log.warn({ err, driverId }, "ошибка обработчика закрытия смены"),
      );
    }

    return {
      shiftId: open.id,
      onlineSeconds: closed?.onlineSeconds ?? 0,
      endReason,
      endedAt: now.toISOString(),
    };
  }

  async takeoverShift(actor: AuthUser): Promise<TakeoverShiftResponse> {
    const open = await findOpenShift(this.deps.sql, actor.id);
    if (!open) throw new DomainError("NOT_FOUND", "Нет открытой смены для перехвата", 404);

    const newDeviceSessionId = newId();
    const now = this.deps.clock.now();
    await updateShiftDeviceSession(this.deps.sql, open.id, newDeviceSessionId);
    await this.deps.redis.set(driverDeviceKey(actor.id), newDeviceSessionId, "EX", 86_400);
    await this.deps.redis.hset(driverStateKey(actor.id), "deviceSessionId", newDeviceSessionId);

    await this.realtime?.publishToUser("driver", actor.id, "driver.device.replaced", {
      at: now.toISOString(),
      newDeviceSessionId,
    });

    const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(actor.id)));
    return {
      shiftId: open.id,
      deviceSessionId: newDeviceSessionId,
      status: state?.status ?? "online",
      sendIntervalMs: DEFAULT_SEND_INTERVAL_MS,
    };
  }

  async getDriverState(driverId: string): Promise<DriverStateResponse> {
    const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(driverId)));
    if (state) {
      return {
        status: state.status,
        shiftId: state.shiftId,
        vehicleId: state.vehicleId,
        vehicleClass: state.vehicleClass,
        deviceSessionId: state.deviceSessionId,
        sendIntervalMs: DEFAULT_SEND_INTERVAL_MS,
        startedAt: state.startedAt,
        lastLocation: {
          lat: state.lat,
          lon: state.lon,
          accuracyM: state.accuracyM,
          speedMps: state.speedMps,
          headingDeg: state.headingDeg,
          receivedAt: new Date(state.receivedAtMs).toISOString(),
        },
      };
    }

    const open = await findOpenShift(this.deps.sql, driverId);
    if (!open) {
      return {
        status: "offline",
        shiftId: null,
        vehicleId: null,
        vehicleClass: null,
        deviceSessionId: null,
        sendIntervalMs: DEFAULT_SEND_INTERVAL_MS,
        startedAt: null,
        lastLocation: null,
      };
    }

    return {
      status: "stale",
      shiftId: open.id,
      vehicleId: open.vehicleId,
      vehicleClass: open.vehicleClass,
      deviceSessionId: open.deviceSessionId,
      sendIntervalMs: DEFAULT_SEND_INTERVAL_MS,
      startedAt: open.startedAt.toISOString(),
      lastLocation: null,
    };
  }

  async listShifts(driverId: string, limit = 20): Promise<DriverShiftItem[]> {
    return listDriverShifts(this.deps.sql, driverId, limit);
  }

  // --- Конвейер приёма GPS (8 шагов из 6.1-C) ---

  async ingestLocationBatch(
    driverId: string,
    rawPayload: unknown,
    socket?: Socket,
  ): Promise<{ accepted: number; rejected: Array<{ seq: number; reason: LocationRejectReason }> }> {
    const parsed = DriverLocationUpdatePayload.safeParse(rawPayload);
    if (!parsed.success) {
      return { accepted: 0, rejected: [] };
    }

    const { deviceSessionId, points } = parsed.data;
    const now = this.deps.clock.now();
    const nowMs = now.getTime();
    const rejected: Array<{ seq: number; reason: LocationRejectReason }> = [];

    let state = parseHotState(await this.deps.redis.hgetall(driverStateKey(driverId)));

    // Самовосстановление после очистки/перезапуска Redis (принцип ADR 0002)
    if (!state) {
      const open = await findOpenShift(this.deps.sql, driverId);
      if (!open) {
        for (const p of points) rejected.push({ seq: p.seq, reason: "NOT_ONLINE" });
        if (rejected[0]) socket?.emit("driver.location.rejected", rejected[0]);
        return { accepted: 0, rejected };
      }
      if (open.deviceSessionId !== deviceSessionId) {
        this.rejectedCounts.deviceNotActive += points.length;
        for (const p of points) rejected.push({ seq: p.seq, reason: "DEVICE_NOT_ACTIVE" });
        if (rejected[0]) socket?.emit("driver.location.rejected", rejected[0]);
        return { accepted: 0, rejected };
      }
      const firstPt = points[0];
      if (firstPt) {
        await this.writeInitialHotState({
          driverId,
          areaCode: this.deps.config.serviceArea,
          vehicleId: open.vehicleId,
          vehicleClass: open.vehicleClass,
          shiftId: open.id,
          deviceSessionId: open.deviceSessionId,
          lat: firstPt.lat,
          lon: firstPt.lon,
          accuracyM: firstPt.accuracyM,
          now,
          startedAt: open.startedAt,
          initialDeviceTsMs: 0,
        });
        this.deps.log.info({ driverId, shiftId: open.id }, "state_restored");
        state = parseHotState(await this.deps.redis.hgetall(driverStateKey(driverId)));
      }
    }

    if (!state) return { accepted: 0, rejected };

    // Проверка активного устройства смены
    const activeDev = (await this.deps.redis.get(driverDeviceKey(driverId))) || state.deviceSessionId;
    if (activeDev && activeDev !== deviceSessionId) {
      this.rejectedCounts.deviceNotActive += points.length;
      for (const p of points) rejected.push({ seq: p.seq, reason: "DEVICE_NOT_ACTIVE" });
      if (rejected[0]) socket?.emit("driver.location.rejected", rejected[0]);
      return { accepted: 0, rejected };
    }

    let accepted = 0;

    for (const pt of points) {
      let flags = 0;
      const rawDeviceMs = new Date(pt.deviceTs).getTime();
      const recordedMs = rawDeviceMs - nowMs > FUTURE_TS_TOLERANCE_MS ? nowMs : rawDeviceMs;
      const isLate = Boolean(pt.late) || nowMs - recordedMs > LATE_POINT_THRESHOLD_MS;
      if (isLate) flags |= LOCATION_FLAGS.LATE;

      // 1. Плохая точность (> 100 м) → в историю с флагом, живую позицию не обновляет
      if (pt.accuracyM > MAX_ACCURACY_M) {
        flags |= LOCATION_FLAGS.LOW_ACCURACY;
        this.rejectedCounts.lowAccuracy += 1;
        rejected.push({ seq: pt.seq, reason: "LOW_ACCURACY" });
        this.history.enqueue({
          driverId,
          recordedAt: new Date(recordedMs),
          receivedAt: now,
          shiftId: state.shiftId,
          orderId: null,
          rawLat: pt.lat,
          rawLon: pt.lon,
          filteredLat: null,
          filteredLon: null,
          accuracyM: pt.accuracyM,
          speedMps: pt.speedMps ?? null,
          headingDeg: pt.headingDeg ?? null,
          source: pt.source ?? "gps",
          flags,
          deviceSeq: pt.seq,
        });
        continue;
      }

      // Опоздавшие точки пишем в историю, не двигая живую машинку
      if (isLate) {
        this.history.enqueue({
          driverId,
          recordedAt: new Date(recordedMs),
          receivedAt: now,
          shiftId: state.shiftId,
          orderId: null,
          rawLat: pt.lat,
          rawLon: pt.lon,
          filteredLat: null,
          filteredLon: null,
          accuracyM: pt.accuracyM,
          speedMps: pt.speedMps ?? null,
          headingDeg: pt.headingDeg ?? null,
          source: pt.source ?? "gps",
          flags,
          deviceSeq: pt.seq,
        });
        continue;
      }

      // 2. Отбраковка телепортов (> 70 м/с)
      const prev = this.lastAcceptedByDriver.get(driverId);
      if (prev && recordedMs > prev.tsMs) {
        const distM = haversineMeters(prev, pt);
        const dtS = Math.max(0.2, (recordedMs - prev.tsMs) / 1000);
        if (distM / dtS > MAX_SPEED_MPS && distM > 150) {
          flags |= LOCATION_FLAGS.OUTLIER;
          this.rejectedCounts.teleport += 1;
          rejected.push({ seq: pt.seq, reason: "TELEPORT" });
          this.history.enqueue({
            driverId,
            recordedAt: new Date(recordedMs),
            receivedAt: now,
            shiftId: state.shiftId,
            orderId: null,
            rawLat: pt.lat,
            rawLon: pt.lon,
            filteredLat: null,
            filteredLon: null,
            accuracyM: pt.accuracyM,
            speedMps: pt.speedMps ?? null,
            headingDeg: pt.headingDeg ?? null,
            source: pt.source ?? "gps",
            flags,
            deviceSeq: pt.seq,
          });
          continue;
        }
      }

      // 3. Детекция стоянки (GPS drift suppression) + 2D-фильтр Калмана
      const rawSpeed = pt.speedMps ?? null;
      const distFromPrev = prev ? haversineMeters(prev, pt) : 999;
      const isStationary =
        prev !== undefined && rawSpeed !== null && rawSpeed < 1.0 && distFromPrev < Math.max(10, pt.accuracyM);

      let filtLat: number;
      let filtLon: number;
      let filtSpeed: number;
      let filtHeading: number;

      if (isStationary && prev) {
        flags |= LOCATION_FLAGS.STATIONARY;
        filtLat = prev.lat;
        filtLon = prev.lon;
        filtSpeed = 0;
        filtHeading = prev.headingDeg;
      } else {
        const est = this.getKalman(driverId).update({
          lat: pt.lat,
          lon: pt.lon,
          accuracyM: pt.accuracyM,
          timestampMs: recordedMs,
        });
        filtLat = est.lat;
        filtLon = est.lon;
        filtSpeed = rawSpeed !== null ? rawSpeed : est.speedMps;

        if (pt.headingDeg != null && filtSpeed > 2) {
          filtHeading = pt.headingDeg;
        } else if (est.headingDeg !== null) {
          filtHeading = est.headingDeg;
        } else if (prev && distFromPrev > 3) {
          filtHeading = initialBearing(prev, { lat: filtLat, lon: filtLon });
        } else {
          filtHeading = prev?.headingDeg ?? 0;
        }
      }

      const cellR9 = pointToH3Cell({ lat: filtLat, lon: filtLon }, H3_DRIVER_CELL_RES);
      const luaRes = await runUpdateLocationLua(this.deps.redis, {
        driverId,
        area: state.area,
        vehicleClass: state.vehicleClass,
        lat: filtLat,
        lon: filtLon,
        accuracyM: pt.accuracyM,
        speedMps: Math.round(filtSpeed * 100) / 100,
        headingDeg: Math.round(filtHeading * 10) / 10,
        deviceTsMs: recordedMs,
        receivedAtMs: nowMs,
        newCellR9: cellR9,
        seq: pt.seq,
      });
      this.noteLuaLatency(luaRes.latencyMs);

      if (luaRes.code !== "OK") {
        if (luaRes.code === "OUT_OF_ORDER") {
          flags |= LOCATION_FLAGS.LATE;
          this.rejectedCounts.outOfOrder += 1;
        }
        rejected.push({ seq: pt.seq, reason: luaRes.code });
        this.history.enqueue({
          driverId,
          recordedAt: new Date(recordedMs),
          receivedAt: now,
          shiftId: state.shiftId,
          orderId: null,
          rawLat: pt.lat,
          rawLon: pt.lon,
          filteredLat: filtLat,
          filteredLon: filtLon,
          accuracyM: pt.accuracyM,
          speedMps: filtSpeed,
          headingDeg: filtHeading,
          source: pt.source ?? "gps",
          flags,
          deviceSeq: pt.seq,
        });
        continue;
      }

      accepted += 1;
      this.updatesCount += 1;
      this.lastAcceptedByDriver.set(driverId, {
        lat: filtLat,
        lon: filtLon,
        tsMs: recordedMs,
        headingDeg: filtHeading,
      });

      // Водитель восстановился из stale
      if (state.status === "stale" && luaRes.status === "online") {
        state.status = "online";
        await recordStatusEvent(this.deps.sql, {
          driverId,
          shiftId: state.shiftId,
          fromStatus: "stale",
          toStatus: "online",
          reason: "resumed",
          at: now,
        });
        await this.realtime?.publishToUser("driver", driverId, "driver.status.changed", {
          status: "online",
          reason: "resumed",
          shiftId: state.shiftId,
          at: now.toISOString(),
        });
      }

      if (luaRes.status === "online") {
        this.markCellDirty({
          driverId,
          lat: filtLat,
          lon: filtLon,
          bearing: Math.round(filtHeading),
          speedMps: Math.round(filtSpeed * 10) / 10,
          vehicleClass: state.vehicleClass,
          ts: nowMs,
          cellR8: h3ParentCell(cellR9, H3_VIEWPORT_RES),
        });
      } else {
        this.markDriverRemovedFromCells(driverId);
      }

      this.history.enqueue({
        driverId,
        recordedAt: new Date(recordedMs),
        receivedAt: now,
        shiftId: state.shiftId,
        orderId: state.orderId,
        rawLat: pt.lat,
        rawLon: pt.lon,
        filteredLat: filtLat,
        filteredLon: filtLon,
        accuracyM: pt.accuracyM,
        speedMps: filtSpeed,
        headingDeg: filtHeading,
        source: pt.source ?? "gps",
        flags,
        deviceSeq: pt.seq,
      });

      if (state.orderId && this.locationAcceptedHooks.length > 0) {
        const locEv = {
          driverId,
          orderId: state.orderId,
          lat: filtLat,
          lon: filtLon,
          accuracyM: pt.accuracyM,
          speedMps: filtSpeed,
          headingDeg: filtHeading,
          at: new Date(recordedMs),
        };
        for (const hook of this.locationAcceptedHooks) {
          await Promise.resolve(hook(locEv)).catch((err) =>
            this.deps.log.warn({ err, driverId, orderId: state.orderId }, "ошибка обработчика GPS поездки"),
          );
        }
      }

      // Адаптивный интервал отправки (стоянка → 10 с, движение → 3 с)
      if (socket && isStationary) {
        socket.emit("driver.config", { sendIntervalMs: STANDSTILL_SEND_INTERVAL_MS, minDistanceM: 10 });
      }
    }

    if (rejected.length > 0 && socket) {
      socket.emit("driver.location.rejected", rejected[0]);
    }

    return { accepted, rejected };
  }

  // --- Ближайшие машины и ETA для пассажира ---

  async findNearbyDrivers(input: {
    lat: number;
    lon: number;
    vehicleClass: string;
    viewerSid: string;
    limit?: number;
    radiusKm?: number;
  }): Promise<NearbyDriversResponse> {
    const area = this.deps.config.serviceArea;
    const limit = Math.min(30, Math.max(1, input.limit ?? 10));
    const radiusKm = input.radiusKm ?? 5;

    const raw = (await this.deps.redis.geosearch(
      geoAvailKey(area, input.vehicleClass),
      "FROMLONLAT",
      input.lon,
      input.lat,
      "BYRADIUS",
      radiusKm,
      "km",
      "ASC",
      "COUNT",
      limit,
      "WITHDIST",
      "WITHCOORD",
    )) as Array<[string, string, [string, string]]>;

    if (raw.length === 0) {
      return { cars: [], nearestEtaS: null, count: 0 };
    }

    const cars: NearbyCar[] = [];
    const sourcesForTable: Array<{ lat: number; lon: number }> = [];

    for (const [driverId, distKmStr, [lonStr, latStr]] of raw) {
      const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(driverId)));
      const lat = Number(latStr);
      const lon = Number(lonStr);
      sourcesForTable.push({ lat, lon });
      cars.push({
        pid: this.pseudonym(input.viewerSid, driverId),
        lat: round4(lat),
        lon: round4(lon),
        bearing: Math.round(state?.headingDeg ?? 0),
        speedMps: state?.speedMps ?? 0,
        vehicleClass: input.vehicleClass,
        ts: state?.receivedAtMs ?? this.deps.clock.now().getTime(),
        distanceM: Math.round(Number(distKmStr) * 1000),
      });
    }

    const nearestEtaS = await this.computeCachedNearestEta(
      { lat: input.lat, lon: input.lon },
      input.vehicleClass,
      sourcesForTable,
    );

    return { cars, nearestEtaS, count: cars.length };
  }

  /** Вызывается из PricingService.createQuotes для показа «машина через N мин» на карточках тарифов. */
  async getNearestEtaForPickup(lat: number, lon: number, vehicleClass: string): Promise<number | null> {
    const h3r8 = pointToH3Cell({ lat, lon }, H3_VIEWPORT_RES);
    const cacheKey = etaNearbyCacheKey(vehicleClass, h3r8);
    const cached = await this.deps.redis.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return (JSON.parse(cached) as { etaS: number | null }).etaS;
      } catch {
        // пересчитаем
      }
    }

    const area = this.deps.config.serviceArea;
    const raw = (await this.deps.redis
      .geosearch(
        geoAvailKey(area, vehicleClass),
        "FROMLONLAT",
        lon,
        lat,
        "BYRADIUS",
        5,
        "km",
        "ASC",
        "COUNT",
        10,
        "WITHCOORD",
      )
      .catch(() => [])) as Array<[string, [string, string]]>;

    if (raw.length === 0) return null;
    const sources = raw.map(([, [lonStr, latStr]]) => ({ lat: Number(latStr), lon: Number(lonStr) }));
    return this.computeCachedNearestEta({ lat, lon }, vehicleClass, sources);
  }

  private async computeCachedNearestEta(
    pickup: { lat: number; lon: number },
    vehicleClass: string,
    sources: Array<{ lat: number; lon: number }>,
  ): Promise<number | null> {
    const h3r8 = pointToH3Cell(pickup, H3_VIEWPORT_RES);
    const cacheKey = etaNearbyCacheKey(vehicleClass, h3r8);
    const cached = await this.deps.redis.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return (JSON.parse(cached) as { etaS: number | null }).etaS;
      } catch {
        // пересчитаем
      }
    }

    let etaS: number | null = null;
    try {
      const table = await this.routing.computeTable({
        sources: sources.slice(0, 10),
        destinations: [pickup],
        compareWithIndividualRoutes: false,
      });
      for (const row of table.durationsS) {
        const d = row[0];
        if (d !== null && d !== undefined && (etaS === null || d < etaS)) {
          etaS = d;
        }
      }
    } catch {
      // Если OSRM недоступен — грубая оценка по ближайшей прямой × 1,35 @ 25 км/ч
      const minD = Math.min(...sources.map((s) => haversineMeters(s, pickup)));
      if (Number.isFinite(minD)) etaS = Math.max(60, Math.round((minD * 1.35) / (25_000 / 3_600)));
    }

    await this.deps.redis
      .set(cacheKey, JSON.stringify({ etaS, count: sources.length }), "EX", ETA_CACHE_TTL_S)
      .catch(() => undefined);
    return etaS;
  }

  // --- Админка: все живые машины и 3 трека (сырой / Калман / OSRM /match) ---

  /** Синхронизация статуса доступности водителя в Redis при назначении/завершении заказа (Фазы 7–9). */
  async setDriverOrderStatus(
    driverId: string,
    nextStatus: DriverAvailabilityStatus,
    orderId: string | null,
  ): Promise<void> {
    const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(driverId)));
    if (!state) return;
    await runTransitionStatusLua(this.deps.redis, {
      driverId,
      area: state.area,
      vehicleClass: state.vehicleClass,
      expectedStatus: null,
      nextStatus,
      nowMs: this.deps.clock.now().getTime(),
    });
    if (orderId) {
      await this.deps.redis.hset(driverStateKey(driverId), "orderId", orderId);
      this.markDriverRemovedFromCells(driverId);
    } else {
      await this.deps.redis.hdel(driverStateKey(driverId), "orderId");
      if (nextStatus === "online" && state.cellR9) {
        this.markCellDirty({
          driverId,
          lat: state.lat,
          lon: state.lon,
          bearing: state.headingDeg,
          speedMps: state.speedMps,
          vehicleClass: state.vehicleClass,
          ts: this.deps.clock.now().getTime(),
          cellR8: h3ParentCell(state.cellR9, H3_VIEWPORT_RES),
        });
      }
    }
  }

  async getLiveDrivers(): Promise<AdminLiveDriversResponse> {
    const area = this.deps.config.serviceArea;
    const ids = await this.deps.redis.zrange(geoOnlineKey(area), 0, -1);
    const items: AdminLiveDriver[] = [];

    for (const driverId of ids) {
      const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(driverId)));
      if (!state) continue;
      items.push({
        driverId,
        shiftId: state.shiftId,
        status: state.status,
        vehicleClass: state.vehicleClass,
        lat: state.lat,
        lon: state.lon,
        headingDeg: state.headingDeg,
        speedMps: state.speedMps,
        accuracyM: state.accuracyM,
        cellR9: state.cellR9,
        receivedAt: new Date(state.receivedAtMs).toISOString(),
      });
    }

    return { items, total: items.length };
  }

  async getDriverTrack(input: {
    driverId: string;
    from: Date;
    to: Date;
    match: boolean;
  }): Promise<AdminDriverTrackResponse> {
    await this.history.flush();
    const rows = await loadDriverTrackPoints(this.deps.sql, input);

    const rawCoords: Array<[number, number]> = [];
    const filteredCoords: Array<[number, number]> = [];
    const matchInput: Array<{ lat: number; lon: number; timestampS: number; radiusM: number }> = [];
    const rejected = { teleport: 0, lowAccuracy: 0, late: 0 };

    for (const r of rows) {
      rawCoords.push([r.rawLon, r.rawLat]);
      if (r.flags & LOCATION_FLAGS.OUTLIER) rejected.teleport += 1;
      if (r.flags & LOCATION_FLAGS.LOW_ACCURACY) rejected.lowAccuracy += 1;
      if (r.flags & LOCATION_FLAGS.LATE) rejected.late += 1;

      if (r.filteredLon !== null && r.filteredLat !== null && !(r.flags & LOCATION_FLAGS.OUTLIER)) {
        filteredCoords.push([r.filteredLon, r.filteredLat]);
        matchInput.push({
          lat: r.filteredLat,
          lon: r.filteredLon,
          timestampS: Math.floor(r.recordedAt.getTime() / 1000),
          radiusM: Math.max(10, Math.min(40, r.accuracyM)),
        });
      }
    }

    const matchedCoords: Array<Array<[number, number]>> = [];
    const confidence: number[] = [];

    if (input.match && matchInput.length >= 2) {
      const matched = await this.routing.matchTrack(matchInput);
      for (const seg of matched.segments) {
        const pts = decodePolyline(seg.polyline6, 6);
        if (pts.length >= 2) {
          matchedCoords.push(pts.map((p) => [p.lon, p.lat]));
          confidence.push(seg.confidence);
        }
      }
    }

    return {
      driverId: input.driverId,
      raw: { type: "LineString", coordinates: rawCoords },
      filtered: { type: "LineString", coordinates: filteredCoords },
      matched: { type: "MultiLineString", coordinates: matchedCoords },
      confidence,
      points: rows.length,
      rejected,
    };
  }

  // --- Уборщик протухших (stale 30 с → offline 5 мин) под leader lease ---

  async sweepStaleDrivers(): Promise<{ markedStale: number; endedOffline: number }> {
    const lease = await withLease(this.deps.redis, "sweeper:drivers", 5_000, async () => {
      const area = this.deps.config.serviceArea;
      const now = this.deps.clock.now();
      const nowMs = now.getTime();
      const staleCutoff = nowMs - STALE_AFTER_MS;
      const endCutoff = nowMs - STALE_END_SHIFT_MS;

      const candidates = await this.deps.redis.zrangebyscore(lastSeenKey(area), "-inf", staleCutoff);
      let markedStale = 0;
      let endedOffline = 0;

      for (const driverId of candidates) {
        const state = parseHotState(await this.deps.redis.hgetall(driverStateKey(driverId)));
        if (!state) {
          await this.deps.redis.zrem(lastSeenKey(area), driverId);
          continue;
        }

        if (state.receivedAtMs <= endCutoff) {
          try {
            await this.endShift(driverId, "stale_timeout");
            endedOffline += 1;
          } catch {
            await this.deps.redis.zrem(lastSeenKey(area), driverId);
          }
          continue;
        }

        if (state.status === "online") {
          const res = await runTransitionStatusLua(this.deps.redis, {
            driverId,
            area: state.area,
            vehicleClass: state.vehicleClass,
            expectedStatus: "online",
            nextStatus: "stale",
            nowMs,
          });
          if (res.ok) {
            markedStale += 1;
            this.markDriverRemovedFromCells(driverId);
            await recordStatusEvent(this.deps.sql, {
              driverId,
              shiftId: state.shiftId,
              fromStatus: "online",
              toStatus: "stale",
              reason: "stale",
              at: now,
            });
            await this.realtime?.publishToUser("driver", driverId, "driver.status.changed", {
              status: "stale",
              reason: "stale",
              shiftId: state.shiftId,
              at: now.toISOString(),
            });
          }
        }
      }

      return { markedStale, endedOffline };
    });

    return lease.acquired ? lease.value : { markedStale: 0, endedOffline: 0 };
  }

  // --- Интеграция с RealtimeService (viewport subscriptions + 1s conflation + density) ---

  attachToRealtime(realtime: RealtimeService): void {
    this.realtime = realtime;
    this.history.start();

    realtime.registerVolatileHandler("driver.location.update", "driver", async (socket, user, payload) => {
      await this.ingestLocationBatch(user.id, payload, socket);
    });

    realtime.registerCommand("map.viewport.set", ["passenger"], MapViewportSetCommand, async (payload, ctx, socket) => {
      const mode: "cars" | "density" = payload.zoom < 13 ? "density" : "cars";
      const nextCells =
        mode === "cars" ? new Set(bboxToH3CellsWithHalo(payload.bbox, H3_VIEWPORT_RES, 30)) : new Set<string>();

      let entry = this.viewportSockets.get(socket.id);
      if (!entry) {
        entry = { socket, viewerSid: ctx.sessionId, cellsR8: new Set(), mode };
        this.viewportSockets.set(socket.id, entry);
        socket.once("disconnect", () => {
          this.viewportSockets.delete(socket.id);
        });
      }

      for (const oldCell of entry.cellsR8) {
        if (!nextCells.has(oldCell)) {
          await socket.leave(`cell:r8:${oldCell}`);
        }
      }
      for (const newCell of nextCells) {
        if (!entry.cellsR8.has(newCell)) {
          await socket.join(`cell:r8:${newCell}`);
        }
      }
      entry.cellsR8 = nextCells;
      entry.mode = mode;

      if (mode === "cars") {
        const snapshot = await this.collectSnapshotForCells(nextCells, ctx.sessionId);
        socket.emit("drivers.nearby.snapshot", { cars: snapshot });
      } else {
        const density = await this.computeDensityR7();
        socket.emit("drivers.density", { res: H3_AUTOCOMPLETE_BIAS_RES, cells: density });
      }

      return { mode, cells: nextCells.size };
    });

    this.startBackgroundLoops();
  }

  private async collectSnapshotForCells(cellsR8: Set<string>, viewerSid: string): Promise<NearbyCar[]> {
    const live = await this.getLiveDrivers();
    const out: NearbyCar[] = [];
    for (const d of live.items) {
      if (d.status !== "online" || !d.cellR9) continue;
      const cellR8 = h3ParentCell(d.cellR9, H3_VIEWPORT_RES);
      if (!cellsR8.has(cellR8)) continue;
      out.push({
        pid: this.pseudonym(viewerSid, d.driverId),
        lat: round4(d.lat),
        lon: round4(d.lon),
        bearing: Math.round(d.headingDeg),
        speedMps: d.speedMps,
        vehicleClass: d.vehicleClass,
        ts: new Date(d.receivedAt).getTime(),
      });
      if (out.length >= 30) break;
    }
    return out;
  }

  private async computeDensityR7(): Promise<Array<{ h3: string; count: number }>> {
    const live = await this.getLiveDrivers();
    const counts = new Map<string, number>();
    for (const d of live.items) {
      if (d.status !== "online" || !d.cellR9) continue;
      const r7 = h3ParentCell(d.cellR9, H3_AUTOCOMPLETE_BIAS_RES);
      counts.set(r7, (counts.get(r7) ?? 0) + 1);
    }
    return [...counts.entries()].map(([h3, count]) => ({ h3, count }));
  }

  private startBackgroundLoops(): void {
    if (!this.batchTimer) {
      this.batchTimer = setInterval(() => {
        void this.flushCellBatches();
      }, 1_000);
      this.batchTimer.unref?.();
    }
    if (!this.densityTimer) {
      this.densityTimer = setInterval(() => {
        void this.publishDensity();
      }, 5_000);
      this.densityTimer.unref?.();
    }
    if (!this.staleTimer) {
      this.staleTimer = setInterval(() => {
        void this.sweepStaleDrivers();
      }, 5_000);
      this.staleTimer.unref?.();
    }
  }

  private async flushCellBatches(): Promise<void> {
    if (this.dirtyByCellR8.size === 0) return;
    const snapshot = new Map(this.dirtyByCellR8);
    this.dirtyByCellR8.clear();
    const nowMs = this.deps.clock.now().getTime();

    // Каждому подписанному сокету пассажира отдаём 1 склеенную пачку со СВОИМИ псевдонимами (viewerSid)
    for (const sub of this.viewportSockets.values()) {
      if (sub.mode !== "cars" || !sub.socket.connected) continue;
      const updates: NearbyCar[] = [];
      const removed: string[] = [];

      for (const cell of sub.cellsR8) {
        const bucket = snapshot.get(cell);
        if (!bucket) continue;
        for (const car of bucket.updates.values()) {
          updates.push({
            pid: this.pseudonym(sub.viewerSid, car.driverId),
            lat: round4(car.lat),
            lon: round4(car.lon),
            bearing: car.bearing,
            speedMps: car.speedMps,
            vehicleClass: car.vehicleClass,
            ts: car.ts,
          });
        }
        for (const driverId of bucket.removed) {
          removed.push(this.pseudonym(sub.viewerSid, driverId));
        }
      }

      if (updates.length > 0 || removed.length > 0) {
        sub.socket.volatile.emit("drivers.nearby.batch", {
          ts: nowMs,
          updates: updates.slice(0, 30),
          removed,
        });
      }
    }

    // Админке отдаём настоящие id и координаты раз в секунду
    if (this.realtime) {
      const adminUpdates = [...snapshot.values()].flatMap((b) => [...b.updates.values()]);
      if (adminUpdates.length > 0) {
        this.realtime.publishToRoom(
          "admin",
          "admin:live",
          "admin.drivers.batch",
          { ts: nowMs, updates: adminUpdates },
          { volatile: true },
        );
      }
    }
  }

  private async publishDensity(): Promise<void> {
    const densitySubs = [...this.viewportSockets.values()].filter((s) => s.mode === "density" && s.socket.connected);
    if (densitySubs.length === 0) return;
    const cells = await this.computeDensityR7();
    for (const sub of densitySubs) {
      sub.socket.volatile.emit("drivers.density", { res: H3_AUTOCOMPLETE_BIAS_RES, cells });
    }
  }

  // --- Метрики, обслуживание партиций и остановка ---

  async getStats(): Promise<DevTrackingStatsResponse> {
    const elapsedS = Math.max(1, (Date.now() - this.statsWindowStartMs) / 1000);
    const sorted = [...this.luaSamplesMs].sort((a, b) => a - b);
    const p95 = sorted.length > 0 ? (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0) : 0;
    const onlineDrivers = await this.deps.redis.zcard(geoOnlineKey(this.deps.config.serviceArea)).catch(() => 0);

    return {
      updatesPerSec: Math.round((this.updatesCount / elapsedS) * 10) / 10,
      rejectedPerSec: {
        teleport: Math.round((this.rejectedCounts.teleport / elapsedS) * 10) / 10,
        outOfOrder: Math.round((this.rejectedCounts.outOfOrder / elapsedS) * 10) / 10,
        lowAccuracy: Math.round((this.rejectedCounts.lowAccuracy / elapsedS) * 10) / 10,
        deviceNotActive: Math.round((this.rejectedCounts.deviceNotActive / elapsedS) * 10) / 10,
      },
      historyBuffer: this.history.bufferSize,
      lastFlushMs: this.history.lastFlushDurationMs,
      luaP95Ms: Math.round(p95 * 100) / 100,
      onlineDrivers,
    };
  }

  async flushHistory(): Promise<number> {
    return this.history.flush();
  }

  async maintainPartitions(retentionDays = 14): Promise<{ created: string[]; dropped: string[] }> {
    return maintainLocationPartitions({
      sql: this.deps.sql,
      redis: this.deps.redis,
      clock: this.deps.clock,
      log: this.deps.log,
      retentionDays,
    });
  }

  async stop(): Promise<void> {
    if (this.batchTimer) clearInterval(this.batchTimer);
    if (this.densityTimer) clearInterval(this.densityTimer);
    if (this.staleTimer) clearInterval(this.staleTimer);
    this.batchTimer = null;
    this.densityTimer = null;
    this.staleTimer = null;
    await this.history.stopAndFlush();
  }
}
