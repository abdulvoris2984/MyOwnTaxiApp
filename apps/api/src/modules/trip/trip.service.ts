import { createHash, randomBytes, randomInt } from "node:crypto";
import type {
  AdminTripInspectResponse,
  LatLon,
  OrderDto,
  OrderStatus,
  PublicShareTripResponse,
  RouteStepItem,
  ShareLinkResponse,
  TripChatMessageDto,
  TripProgressDto,
  TripRouteDto,
  TripRouteLeg,
  TripRouteReason,
  TripSnapshotResponse,
  TripWaitingDto,
} from "@taxi/contracts";
import {
  angularDiffDeg,
  decodePolyline,
  encodePolyline,
  haversineMeters,
  type PreparedRouteIndex,
  prepareRouteIndex,
  projectOntoPolyline,
} from "@taxi/geo";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import type { AuthUser } from "../identity";
import type { OrderService } from "../orders";
import type { RealtimeService } from "../realtime";
import type { RoutingService } from "../routing";
import { driverStateKey, type TrackingService } from "../tracking";
import {
  countUnreadChat,
  findActiveShareLinkByHash,
  getLatestOrderRoute,
  getOrderTripMeta,
  incrementShareViews,
  insertChatMessageIdempotent,
  insertOrderRoute,
  insertShareLink,
  listChatMessages,
  listOrderRoutes,
  loadTripLocationPoints,
  markApproachingNotified,
  markChatMessagesRead,
  revokeShareLinksForOrder,
  saveTripFinalization,
  setArrivedDistance,
  setCompletionMetadata,
  setOrderPin,
  setWaitingPaidS,
} from "./trip.repository";

const FREE_WAITING_S = 180; // 3 минуты бесплатного ожидания
const WAITING_RATE_PER_MIN_MINOR = 70_000; // 700 сум/мин = 70 000 тийинов/мин
const PIN_MAX_ATTEMPTS = 5;
const DROPOFF_MAX_DISTANCE_M = 300;
const APPROACHING_ETA_S = 60;
const APPROACHING_DIST_M = 300;
const GEOFENCE_ENTER_M = 50;
const GEOFENCE_EXIT_M = 80;
const REROUTE_COOLDOWN_S = 15;
const OFF_ROUTE_CONSECUTIVE_MIN = 3;
const PHONE_REGEX = /(?:\+?\d[\d\s\-()]{8,}\d)/;

const tripProgressKey = (orderId: string) => `trip:progress:${orderId}`;
const tripRerouteCooldownKey = (orderId: string) => `trip:reroute-cooldown:${orderId}`;
const tripPinAttemptsKey = (orderId: string) => `trip:pin-attempts:${orderId}`;

type CachedRouteRuntime = {
  version: number;
  leg: TripRouteLeg;
  durationS: number;
  distanceM: number;
  index: PreparedRouteIndex;
  target: LatLon;
  offRouteStreak: number;
  lastSegIdx: number;
  lastAlongTrackM: number;
  kPace: number;
  lastEtaShownS: number | null;
  geofenceInside: boolean;
  insideSinceMs: number | null;
  arrivalSuggested: boolean;
};

/**
 * Модуль исполнения поездки (Фаза 9):
 * - активный маршрут с версионированием (`to_pickup`, `to_dropoff`, `reroute`);
 * - живой прогресс along-track / cross-track, темп EWMA, гистерезис схода с маршрута и геофенса;
 * - PIN посадки (до 5 попыток), бесплатное/платное ожидание, защита от раннего завершения > 300 м;
 * - идемпотентный чат с квитанциями прочтения;
 * - публичная capability-ссылка `/share/:token` без PII пассажира;
 * - финализация фактического пробега через OSRM `/match` с fallback на haversine.
 */
export class TripService {
  private readonly routeCache = new Map<string, CachedRouteRuntime>();
  private pinEnabledDefault = false;

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">,
    private readonly orders: OrderService,
    private readonly routing: RoutingService,
    private readonly realtime: RealtimeService,
    private readonly tracking: TrackingService,
  ) {
    // 1. Валидация PIN и фиксация платного ожидания при старте поездки
    this.orders.setBeforeStartHook(async (orderId, driverId, pin) => {
      await this.validateStartAndRecordWaiting(orderId, driverId, pin);
    });

    // 2. Проверка геофенса завершения (≤ 300 м или указана причина)
    this.orders.setBeforeCompleteHook(async (orderId, driverId, location, reason) => {
      await this.validateCompleteAndRecordMeta(orderId, driverId, location, reason);
    });

    // 3. Реакция на переходы статусов заказа
    this.orders.onOrderTransition(async (order, prevStatus) => {
      await this.handleOrderTransition(order, prevStatus);
    });

    // 4. Реакция на каждую принятую GPS-точку водителя с активным заказом
    this.tracking.onLocationAccepted(async (ev) => {
      await this.handleDriverLocation(ev);
    });
  }

  setPinEnabledDefault(enabled: boolean): void {
    this.pinEnabledDefault = enabled;
  }

  // --- Реакции на жизненный цикл заказа ---

  async handleOrderTransition(order: OrderDto, _prevStatus: OrderStatus): Promise<void> {
    const now = this.deps.clock.now();

    if (order.status === "driver_assigned" && order.driverId) {
      // Генерируем 4-значный PIN посадки
      const pin = String(randomInt(1000, 10000));
      const pinFlag = await this.isPinFlagEnabled();
      await setOrderPin(this.deps.sql, order.id, pin, pinFlag);

      // Строим плечо 1: от позиции водителя до точки подачи (approaches=curb)
      const driverPos = await this.getDriverCurrentPosition(order.driverId);
      const origin = driverPos ?? { lat: order.pickup.lat + 0.004, lon: order.pickup.lon + 0.004 };
      await this.buildAndPublishRoute(order, "to_pickup", "initial", origin, order.pickup);
      return;
    }

    if (order.status === "driver_arrived" && order.driverId) {
      const driverPos = await this.getDriverCurrentPosition(order.driverId);
      if (driverPos) {
        await setArrivedDistance(this.deps.sql, order.id, haversineMeters(driverPos, order.pickup));
      }
      const arrivedAt = order.arrivedAt ? new Date(order.arrivedAt) : now;
      const freeEndsAt = new Date(arrivedAt.getTime() + FREE_WAITING_S * 1000);
      const waitingPayload = {
        orderId: order.id,
        arrivedAt: arrivedAt.toISOString(),
        freeEndsAt: freeEndsAt.toISOString(),
        paidSince: null,
        ratePerMinMinor: WAITING_RATE_PER_MIN_MINOR,
      };
      await this.realtime.publishToUser("passenger", order.passengerId, "trip.waiting.updated", waitingPayload);
      await this.realtime.publishToUser("driver", order.driverId, "trip.waiting.updated", waitingPayload);
      return;
    }

    if (order.status === "in_progress" && order.driverId) {
      // Строим плечо 2: от фактической позиции водителя до dropoff
      const driverPos = await this.getDriverCurrentPosition(order.driverId);
      const origin = driverPos ?? order.pickup;
      await this.buildAndPublishRoute(order, "to_dropoff", "start", origin, order.dropoff);
      return;
    }

    if (order.status === "completed") {
      this.routeCache.delete(order.id);
      // Запускаем финализацию фактического пробега (асинхронно, не блокируя ответ)
      void this.finalizeTrip(order.id).catch((err) =>
        this.deps.log.warn({ err, orderId: order.id }, "ошибка асинхронной финализации поездки"),
      );
      return;
    }

    if (order.status === "cancelled" || order.status === "no_drivers_found") {
      this.routeCache.delete(order.id);
    }
  }

  private async isPinFlagEnabled(): Promise<boolean> {
    if (this.pinEnabledDefault) return true;
    const rows = await this.deps.sql<Array<{ enabled: boolean }>>`
      select enabled from ops.feature_flags where key = 'trip.pin.enabled' limit 1
    `;
    return rows[0]?.enabled ?? false;
  }

  private async getDriverCurrentPosition(driverId: string): Promise<LatLon | null> {
    const raw = await this.deps.redis.hgetall(driverStateKey(driverId));
    const lat = Number(raw.lat ?? 0);
    const lon = Number(raw.lon ?? 0);
    if (lat === 0 && lon === 0) return null;
    return { lat, lon };
  }

  private async buildAndPublishRoute(
    order: OrderDto,
    leg: TripRouteLeg,
    reason: TripRouteReason,
    origin: LatLon,
    target: LatLon,
  ): Promise<TripRouteDto> {
    const now = this.deps.clock.now();
    const meta = await getOrderTripMeta(this.deps.sql, order.id);
    const nextVersion = (meta?.activeRouteVersion ?? 0) + 1;

    let polyline6 = encodePolyline([origin, target], 6);
    let distanceM = Math.max(10, Math.round(haversineMeters(origin, target)));
    let durationS = Math.max(15, Math.round(distanceM / 8.5));
    let steps: RouteStepItem[] = [];

    if (distanceM >= 100) {
      try {
        const res = await this.routing.computeRoute(
          {
            pickup: origin,
            dropoff: target,
            alternatives: false,
            steps: true,
            approach: leg === "to_pickup" ? "curb" : "unrestricted",
          },
          { allowApproximateFallback: true },
        );
        const primary = res.routes[0];
        if (primary) {
          polyline6 = primary.polyline6;
          distanceM = primary.distanceM;
          durationS = primary.etaS;
          steps = primary.steps ?? [];
        }
      } catch {
        // Оставляем fallback-линию, если точки слишком близко или OSRM недоступен
      }
    }

    const saved = await insertOrderRoute(this.deps.sql, {
      id: newId(),
      orderId: order.id,
      version: nextVersion,
      leg,
      reason,
      originLat: origin.lat,
      originLon: origin.lon,
      polyline6,
      distanceM,
      durationS,
      steps,
      now,
    });

    const pts = decodePolyline(polyline6, 6);
    const index = prepareRouteIndex(pts.length >= 2 ? pts : [origin, target]);
    this.routeCache.set(order.id, {
      version: saved.version,
      leg,
      durationS: saved.durationS,
      distanceM: saved.distanceM,
      index,
      target,
      offRouteStreak: 0,
      lastSegIdx: 0,
      lastAlongTrackM: 0,
      kPace: 1.0,
      lastEtaShownS: saved.durationS,
      geofenceInside: false,
      insideSinceMs: null,
      arrivalSuggested: false,
    });

    const payload = {
      orderId: order.id,
      routeVersion: saved.version,
      leg: saved.leg,
      polyline6: saved.polyline6,
      distanceM: saved.distanceM,
      durationS: saved.durationS,
      steps: saved.steps,
      reason: saved.reason,
    };
    await this.realtime.publishToUser("passenger", order.passengerId, "trip.route.updated", payload);
    if (order.driverId) {
      await this.realtime.publishToUser("driver", order.driverId, "trip.route.updated", payload);
    }

    return saved;
  }

  // --- Обработка живых GPS-точек поездки (проекция, ETA, сход с маршрута, геофенсы) ---

  async handleDriverLocation(ev: {
    driverId: string;
    orderId: string;
    lat: number;
    lon: number;
    accuracyM: number;
    speedMps: number;
    headingDeg: number;
    at: Date;
  }): Promise<TripProgressDto | null> {
    const order = await this.orders.getOrderById(ev.orderId);
    if (
      !order ||
      (order.status !== "driver_assigned" && order.status !== "driver_arrived" && order.status !== "in_progress")
    ) {
      return null;
    }

    let rt = this.routeCache.get(order.id);
    if (!rt) {
      const latest = await getLatestOrderRoute(this.deps.sql, order.id);
      if (latest) {
        const pts = decodePolyline(latest.polyline6, 6);
        const target = latest.leg === "to_pickup" ? order.pickup : order.dropoff;
        rt = {
          version: latest.version,
          leg: latest.leg,
          durationS: latest.durationS,
          distanceM: latest.distanceM,
          index: prepareRouteIndex(pts.length >= 2 ? pts : [order.pickup, target]),
          target,
          offRouteStreak: 0,
          lastSegIdx: 0,
          lastAlongTrackM: 0,
          kPace: 1.0,
          lastEtaShownS: latest.durationS,
          geofenceInside: false,
          insideSinceMs: null,
          arrivalSuggested: false,
        };
        this.routeCache.set(order.id, rt);
      } else {
        const leg: TripRouteLeg = order.status === "in_progress" ? "to_dropoff" : "to_pickup";
        await this.buildAndPublishRoute(
          order,
          leg,
          "initial",
          { lat: ev.lat, lon: ev.lon },
          leg === "to_pickup" ? order.pickup : order.dropoff,
        );
        rt = this.routeCache.get(order.id);
      }
    }
    if (!rt) return null;

    const proj = projectOntoPolyline({ lat: ev.lat, lon: ev.lon }, rt.index, rt.lastSegIdx, 30);

    // Монотонность прогресса (не откатываемся назад при мелком шуме GPS ≤ 15 м)
    const alongTrackM =
      proj.alongTrackM + 15 >= rt.lastAlongTrackM ? Math.max(proj.alongTrackM, rt.lastAlongTrackM) : proj.alongTrackM;
    const remainingM = Math.max(0, rt.index.totalM - alongTrackM);
    rt.lastSegIdx = proj.segmentIdx;
    rt.lastAlongTrackM = alongTrackM;

    // Расчёт оставшегося ETA с EWMA темпом (ограничен [0.7, 2.0])
    const baseSpeedMps = rt.durationS > 0 && rt.distanceM > 0 ? rt.distanceM / rt.durationS : 8.5;
    if (ev.speedMps > 2.5 && baseSpeedMps > 1) {
      const instantRatio = Math.max(0.7, Math.min(2.0, baseSpeedMps / ev.speedMps));
      rt.kPace = rt.kPace * 0.8 + instantRatio * 0.2;
    }
    const rawEtaS = Math.max(0, Math.round((remainingM / Math.max(2, baseSpeedMps)) * rt.kPace));
    // Сглаживание ETA: обновляем только при изменении > 30 с или переходе минуты
    const shownEtaS =
      rt.lastEtaShownS === null ||
      Math.abs(rawEtaS - rt.lastEtaShownS) >= 30 ||
      Math.floor(rawEtaS / 60) !== Math.floor(rt.lastEtaShownS / 60)
        ? rawEtaS
        : rt.lastEtaShownS;
    rt.lastEtaShownS = shownEtaS;

    // Детекция схода с маршрута (гистерезис: > max(50м, 2*accuracy) 3 точки подряд или движение против маршрута > 120°)
    const offThreshold = Math.max(50, 2 * ev.accuracyM);
    const wrongWay = ev.speedMps >= 3 && angularDiffDeg(ev.headingDeg, proj.segmentBearingDeg) > 120;
    const isDeviated = proj.crossTrackM > offThreshold || wrongWay;

    if (isDeviated) {
      rt.offRouteStreak += 1;
    } else if (proj.crossTrackM < 25) {
      rt.offRouteStreak = 0;
    }
    const offRoute = rt.offRouteStreak >= OFF_ROUTE_CONSECUTIVE_MIN;

    if (offRoute && order.status !== "driver_arrived") {
      const canReroute = await this.deps.redis.set(
        tripRerouteCooldownKey(order.id),
        "1",
        "EX",
        REROUTE_COOLDOWN_S,
        "NX",
      );
      if (canReroute === "OK") {
        await this.buildAndPublishRoute(order, rt.leg, "reroute", { lat: ev.lat, lon: ev.lon }, rt.target);
        rt = this.routeCache.get(order.id) ?? rt;
      }
    }

    // Геофенсы подачи (только для driver_assigned)
    if (order.status === "driver_assigned") {
      const distToPickup = haversineMeters({ lat: ev.lat, lon: ev.lon }, order.pickup);
      if (shownEtaS <= APPROACHING_ETA_S || distToPickup < APPROACHING_DIST_M) {
        const shouldNotify = await markApproachingNotified(this.deps.sql, order.id, ev.at);
        if (shouldNotify) {
          await this.realtime.publishToUser("passenger", order.passengerId, "trip.driver.approaching", {
            orderId: order.id,
            etaS: shownEtaS,
          });
        }
      }

      if (!rt.geofenceInside && distToPickup < GEOFENCE_ENTER_M) {
        rt.geofenceInside = true;
        rt.insideSinceMs = ev.at.getTime();
      } else if (rt.geofenceInside && distToPickup > GEOFENCE_EXIT_M) {
        rt.geofenceInside = false;
        rt.insideSinceMs = null;
      }

      if (
        rt.geofenceInside &&
        !rt.arrivalSuggested &&
        ev.speedMps < 2 &&
        rt.insideSinceMs !== null &&
        ev.at.getTime() - rt.insideSinceMs >= 10_000
      ) {
        rt.arrivalSuggested = true;
        await this.realtime.publishToUser(
          "driver",
          ev.driverId,
          "trip.arrival.suggested",
          { orderId: order.id, distanceM: Math.round(distToPickup) },
          { durable: false },
        );
      }
    }

    const progress: TripProgressDto = {
      routeVersion: rt.version,
      sM: Math.round(alongTrackM),
      remainingM: Math.round(remainingM),
      etaS: shownEtaS,
      crossTrackM: Math.round(proj.crossTrackM),
      offRoute,
      lat: proj.crossTrackM < 30 ? proj.nearestPoint.lat : ev.lat,
      lon: proj.crossTrackM < 30 ? proj.nearestPoint.lon : ev.lon,
      bearing: Math.round(ev.headingDeg),
      speedMps: Math.round(ev.speedMps * 10) / 10,
      at: ev.at.toISOString(),
    };

    await this.deps.redis
      .hset(tripProgressKey(order.id), {
        routeVersion: String(progress.routeVersion),
        sM: String(progress.sM),
        remainingM: String(progress.remainingM),
        etaS: String(progress.etaS),
        crossTrackM: String(progress.crossTrackM),
        offRoute: progress.offRoute ? "1" : "0",
        lat: String(progress.lat),
        lon: String(progress.lon),
        bearing: String(progress.bearing),
        speedMps: String(progress.speedMps),
        at: progress.at,
      })
      .then(() => this.deps.redis.expire(tripProgressKey(order.id), 86_400))
      .catch(() => undefined);

    await this.realtime.publishToUser(
      "passenger",
      order.passengerId,
      "trip.driver.position",
      {
        orderId: order.id,
        lat: progress.lat,
        lon: progress.lon,
        bearing: progress.bearing,
        speedMps: progress.speedMps,
        ts: ev.at.getTime(),
        progress: {
          routeVersion: progress.routeVersion,
          sM: progress.sM,
          remainingM: progress.remainingM,
          etaS: progress.etaS,
          offRoute: progress.offRoute,
        },
      },
      { durable: false },
    );

    return progress;
  }

  // --- PIN посадки, ожидание и геофенс завершения ---

  private async validateStartAndRecordWaiting(orderId: string, driverId: string, pin?: string): Promise<void> {
    const meta = await getOrderTripMeta(this.deps.sql, orderId);
    if (!meta || meta.driverId !== driverId || meta.status !== "driver_arrived") return;

    if (meta.pinEnabled && meta.startPin) {
      const attemptsKey = tripPinAttemptsKey(orderId);
      const currentAttempts = Number((await this.deps.redis.get(attemptsKey)) ?? 0);
      if (currentAttempts >= PIN_MAX_ATTEMPTS) {
        throw new DomainError(
          "PIN_ATTEMPTS_EXCEEDED",
          "Превышено число попыток ввода PIN-кода (5) — свяжитесь с пассажиром в чате",
          429,
          { attemptsLeft: 0 },
        );
      }

      if (!pin || pin.trim() !== meta.startPin.trim()) {
        const nextAttempts = await this.deps.redis.incr(attemptsKey);
        await this.deps.redis.expire(attemptsKey, 3600);
        const attemptsLeft = Math.max(0, PIN_MAX_ATTEMPTS - nextAttempts);
        if (attemptsLeft === 0) {
          throw new DomainError(
            "PIN_ATTEMPTS_EXCEEDED",
            "Превышено число попыток ввода PIN-кода (5) — свяжитесь с пассажиром в чате",
            429,
            { attemptsLeft: 0 },
          );
        }
        throw new DomainError("PIN_INVALID", `Неверный PIN-код посадки (осталось попыток: ${attemptsLeft})`, 422, {
          attemptsLeft,
        });
      }
    }

    if (meta.arrivedAt) {
      const waitedS = Math.max(0, Math.round((this.deps.clock.now().getTime() - meta.arrivedAt.getTime()) / 1000));
      const paidS = Math.max(0, waitedS - FREE_WAITING_S);
      await setWaitingPaidS(this.deps.sql, orderId, paidS);
    }
  }

  private async validateCompleteAndRecordMeta(
    orderId: string,
    driverId: string,
    location?: LatLon,
    reason?: string | null,
  ): Promise<void> {
    const meta = await getOrderTripMeta(this.deps.sql, orderId);
    if (!meta || meta.driverId !== driverId || meta.status !== "in_progress") return;

    const pos = location ?? (await this.getDriverCurrentPosition(driverId));
    if (!pos) {
      await setCompletionMetadata(this.deps.sql, {
        orderId,
        distanceM: null,
        farFromDropoff: false,
        reason: reason ?? null,
      });
      return;
    }

    const distM = Math.round(haversineMeters(pos, { lat: meta.dropoffLat, lon: meta.dropoffLon }));
    const far = distM > DROPOFF_MAX_DISTANCE_M;
    if (far && !reason) {
      throw new DomainError(
        "TOO_FAR_FROM_DROPOFF",
        `До точки назначения ещё ${distM} м (> ${DROPOFF_MAX_DISTANCE_M} м) — укажите причину раннего завершения`,
        422,
        {
          distanceM: distM,
          allowedReasons: ["passenger_requested_early", "road_blocked", "emergency", "other"],
        },
      );
    }

    await setCompletionMetadata(this.deps.sql, {
      orderId,
      distanceM: distM,
      farFromDropoff: far,
      reason: reason ?? null,
    });
  }

  // --- Снимок исполнения поездки и админ-инспектор ---

  async getTripSnapshot(actor: AuthUser, orderId: string): Promise<TripSnapshotResponse> {
    const order = await this.orders.getOrderForActor(actor, orderId);
    const meta = await getOrderTripMeta(this.deps.sql, orderId);
    if (!meta) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);

    const [route, unread, rawProg] = await Promise.all([
      getLatestOrderRoute(this.deps.sql, orderId),
      countUnreadChat(this.deps.sql, orderId, actor.id),
      this.deps.redis.hgetall(tripProgressKey(orderId)),
    ]);

    const progress: TripProgressDto | null =
      rawProg.at && rawProg.lat
        ? {
            routeVersion: Number(rawProg.routeVersion ?? 0),
            sM: Number(rawProg.sM ?? 0),
            remainingM: Number(rawProg.remainingM ?? 0),
            etaS: Number(rawProg.etaS ?? 0),
            crossTrackM: Number(rawProg.crossTrackM ?? 0),
            offRoute: rawProg.offRoute === "1",
            lat: Number(rawProg.lat),
            lon: Number(rawProg.lon),
            bearing: Number(rawProg.bearing ?? 0),
            speedMps: Number(rawProg.speedMps ?? 0),
            at: rawProg.at,
          }
        : null;

    let waiting: TripWaitingDto | null = null;
    if (meta.arrivedAt) {
      const nowMs = this.deps.clock.now().getTime();
      const freeEndsAt = new Date(meta.arrivedAt.getTime() + FREE_WAITING_S * 1000);
      const livePaidS =
        meta.waitingPaidS !== null ? meta.waitingPaidS : Math.max(0, Math.round((nowMs - freeEndsAt.getTime()) / 1000));
      waiting = {
        arrivedAt: meta.arrivedAt.toISOString(),
        freeEndsAt: freeEndsAt.toISOString(),
        freeWaitingS: FREE_WAITING_S,
        paidS: livePaidS,
        ratePerMinMinor: WAITING_RATE_PER_MIN_MINOR,
      };
    }

    const isPassenger = actor.id === order.passengerId || actor.roles.includes("admin");
    return {
      orderId: order.id,
      status: order.status,
      route,
      progress,
      waiting,
      pinEnabled: meta.pinEnabled,
      // PIN виден ТОЛЬКО пассажиру (и админу) — водитель его не получает!
      pin: isPassenger && meta.startPin ? meta.startPin.trim() : null,
      rerouteCount: meta.rerouteCount,
      finalizeStatus: meta.finalizeStatus,
      actualDistanceM: meta.actualDistanceM,
      actualDurationS: meta.actualDurationS,
      chat: { unread },
    };
  }

  async getDevPin(orderId: string): Promise<{ pin: string | null; pinEnabled: boolean }> {
    const meta = await getOrderTripMeta(this.deps.sql, orderId);
    if (!meta) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
    return { pin: meta.startPin?.trim() ?? null, pinEnabled: meta.pinEnabled };
  }

  async getAdminTripInspect(orderId: string): Promise<AdminTripInspectResponse> {
    const meta = await getOrderTripMeta(this.deps.sql, orderId);
    if (!meta) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
    const [routes, messages] = await Promise.all([
      listOrderRoutes(this.deps.sql, orderId),
      listChatMessages(this.deps.sql, orderId),
    ]);
    return {
      orderId: meta.orderId,
      status: meta.status as OrderStatus,
      routes,
      rerouteCount: meta.rerouteCount,
      arrivedDistanceM: meta.arrivedDistanceM,
      completedDistanceM: meta.completedDistanceM,
      completedFarFromDropoff: meta.completedFarFromDropoff,
      completeReason: meta.completeReason,
      waitingPaidS: meta.waitingPaidS,
      actualDistanceM: meta.actualDistanceM,
      actualDurationS: meta.actualDurationS,
      matchedPolyline6: meta.matchedPolyline6,
      matchConfidence: meta.matchConfidence,
      gapBridgedM: meta.gapBridgedM,
      finalizeStatus: meta.finalizeStatus,
      messages,
    };
  }

  // --- Чат пассажир ↔ водитель ---

  async listChat(actor: AuthUser, orderId: string, afterId?: string): Promise<TripChatMessageDto[]> {
    await this.orders.getOrderForActor(actor, orderId);
    return listChatMessages(this.deps.sql, orderId, afterId);
  }

  async sendChatMessage(
    actor: AuthUser,
    orderId: string,
    input: { id: string; text: string },
  ): Promise<{ message: TripChatMessageDto; created: boolean }> {
    const order = await this.orders.getOrderForActor(actor, orderId);
    const now = this.deps.clock.now();

    // Чат доступен с назначения до 30 минут после завершения
    if (order.status === "searching" || order.status === "no_drivers_found") {
      throw new DomainError("CHAT_UNAVAILABLE", "Чат доступен только после назначения водителя", 409);
    }
    const endedAt = order.completedAt ?? order.cancelledAt;
    if (endedAt && now.getTime() - new Date(endedAt).getTime() > 30 * 60_000) {
      throw new DomainError("CHAT_CLOSED", "Чат закрыт (прошло более 30 минут после завершения поездки)", 409);
    }

    const senderRole: "passenger" | "driver" = actor.id === order.driverId ? "driver" : "passenger";
    const { message, created } = await insertChatMessageIdempotent(this.deps.sql, {
      id: input.id,
      orderId,
      senderId: actor.id,
      senderRole,
      text: input.text,
      now,
    });

    const enriched: TripChatMessageDto = {
      ...message,
      ...(PHONE_REGEX.test(message.text) ? { containsPhoneWarning: true } : {}),
    };

    if (created) {
      const payload = { orderId, message: enriched };
      await this.realtime.publishToUser("passenger", order.passengerId, "chat.message.created", payload);
      if (order.driverId) {
        await this.realtime.publishToUser("driver", order.driverId, "chat.message.created", payload);
      }
    }

    return { message: enriched, created };
  }

  async markChatRead(actor: AuthUser, orderId: string, upToId: string): Promise<{ marked: number }> {
    const order = await this.orders.getOrderForActor(actor, orderId);
    const now = this.deps.clock.now();
    const ids = await markChatMessagesRead(this.deps.sql, {
      orderId,
      readerId: actor.id,
      upToId,
      now,
    });

    if (ids.length > 0) {
      const otherNs = actor.id === order.passengerId ? "driver" : "passenger";
      const otherId = actor.id === order.passengerId ? order.driverId : order.passengerId;
      if (otherId) {
        await this.realtime.publishToUser(otherNs, otherId, "chat.receipt", {
          orderId,
          ids,
          deliveredAt: now.toISOString(),
          readAt: now.toISOString(),
        });
      }
    }

    return { marked: ids.length };
  }

  // --- Публичный шеринг поездки (Capability URL) ---

  async createShareLink(actor: AuthUser, orderId: string): Promise<ShareLinkResponse> {
    const order = await this.orders.getOrderForActor(actor, orderId);
    if (order.passengerId !== actor.id && !actor.roles.includes("admin")) {
      throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
    }

    const now = this.deps.clock.now();
    const token = randomBytes(16).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest();
    const expiresAt = new Date(now.getTime() + 4 * 3600_000);

    await insertShareLink(this.deps.sql, {
      id: newId(),
      orderId: order.id,
      tokenHash,
      createdBy: actor.id,
      now,
      expiresAt,
    });

    return {
      token,
      url: `http://passenger.localhost:5173/share/${token}`,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async revokeShareLink(actor: AuthUser, orderId: string): Promise<{ revoked: number }> {
    const order = await this.orders.getOrderForActor(actor, orderId);
    if (order.passengerId !== actor.id && !actor.roles.includes("admin")) {
      throw new DomainError("NOT_FOUND", "Заказ не найден", 404);
    }
    const revoked = await revokeShareLinksForOrder(this.deps.sql, orderId, this.deps.clock.now());
    return { revoked };
  }

  async getPublicSharedTrip(token: string): Promise<PublicShareTripResponse> {
    const now = this.deps.clock.now();
    const tokenHash = createHash("sha256").update(token).digest();
    const link = await findActiveShareLinkByHash(this.deps.sql, tokenHash, now);
    if (!link) throw new DomainError("NOT_FOUND", "Ссылка на поездку недействительна или истекла", 404);

    const order = await this.orders.getOrderById(link.orderId);
    if (!order) throw new DomainError("NOT_FOUND", "Поездка не найдена", 404);

    // Срок ссылки после завершения поездки — не более 15 минут
    const endedAt = order.completedAt ?? order.cancelledAt;
    if (endedAt && now.getTime() - new Date(endedAt).getTime() > 15 * 60_000) {
      throw new DomainError("NOT_FOUND", "Ссылка на поездку истекла", 404);
    }

    await incrementShareViews(this.deps.sql, link.id);
    const [route, rawProg] = await Promise.all([
      getLatestOrderRoute(this.deps.sql, order.id),
      this.deps.redis.hgetall(tripProgressKey(order.id)),
    ]);

    return {
      status: order.status,
      driver: order.driver,
      vehicle: order.vehicle,
      position:
        rawProg.lat && rawProg.lon
          ? { lat: Number(rawProg.lat), lon: Number(rawProg.lon), bearing: Number(rawProg.bearing ?? 0) }
          : null,
      route: route
        ? {
            version: route.version,
            leg: route.leg,
            polyline6: route.polyline6,
            distanceM: route.distanceM,
          }
        : null,
      etaS: rawProg.etaS ? Number(rawProg.etaS) : (route?.durationS ?? null),
      expiresAt: link.expiresAt.toISOString(),
    };
  }

  // --- Финализация фактического пробега (вход для Фазы 10) ---

  async finalizeTrip(orderId: string): Promise<{
    actualDistanceM: number;
    actualDurationS: number;
    matchConfidence: number | null;
    finalizeStatus: "done";
  }> {
    const meta = await getOrderTripMeta(this.deps.sql, orderId);
    if (!meta) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);

    const startedAt = meta.startedAt ?? meta.arrivedAt ?? this.deps.clock.now();
    const completedAt = meta.completedAt ?? this.deps.clock.now();
    const actualDurationS = Math.max(1, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000));

    let actualDistanceM = meta.routeDistanceM;
    let matchedPolyline6: string | null = meta.routePolyline6;
    let matchConfidence: number | null = null;
    let gapBridgedM = 0;

    if (meta.driverId) {
      const points = await loadTripLocationPoints(this.deps.sql, {
        orderId,
        driverId: meta.driverId,
        from: startedAt,
        to: completedAt,
      });

      if (points.length >= 2) {
        try {
          const matchRes = await this.routing.matchTrack(
            points.map((p) => ({
              lat: p.lat,
              lon: p.lon,
              timestampS: Math.floor(p.recordedAt.getTime() / 1000),
              radiusM: Math.max(10, Math.min(50, p.accuracyM)),
            })),
          );

          if (matchRes.segments.length > 0) {
            const avgConf = matchRes.segments.reduce((acc, s) => acc + s.confidence, 0) / matchRes.segments.length;
            matchConfidence = Math.round(avgConf * 1000) / 1000;
            const matchedSumM = matchRes.segments.reduce((acc, s) => acc + s.distanceM, 0);

            if (avgConf >= 0.3 && matchedSumM > 0) {
              actualDistanceM = matchedSumM;
              matchedPolyline6 = matchRes.segments[0]?.polyline6 ?? meta.routePolyline6;
              // Если были разрывы (>1 сегмента), оцениваем мосты между концом предыдущего и началом следующего
              for (let i = 1; i < matchRes.segments.length; i++) {
                const prevPts = decodePolyline(matchRes.segments[i - 1]?.polyline6 ?? "", 6);
                const nextPts = decodePolyline(matchRes.segments[i]?.polyline6 ?? "", 6);
                const endPrev = prevPts[prevPts.length - 1];
                const startNext = nextPts[0];
                if (endPrev && startNext) {
                  gapBridgedM += Math.round(haversineMeters(endPrev, startNext));
                }
              }
              actualDistanceM += gapBridgedM;
            } else {
              // Низкая уверенность → запасной вариант: сумма haversine по отфильтрованным точкам
              let sum = 0;
              for (let i = 1; i < points.length; i++) {
                const a = points[i - 1];
                const b = points[i];
                if (a && b) sum += haversineMeters(a, b);
              }
              actualDistanceM = Math.round(sum);
            }
          }
        } catch {
          // OSRM /match недоступен → fallback на haversine
          let sum = 0;
          for (let i = 1; i < points.length; i++) {
            const a = points[i - 1];
            const b = points[i];
            if (a && b) sum += haversineMeters(a, b);
          }
          if (sum > 0) actualDistanceM = Math.round(sum);
        }
      }
    }

    await saveTripFinalization(this.deps.sql, {
      orderId,
      actualDistanceM,
      actualDurationS,
      matchedPolyline6,
      matchConfidence,
      gapBridgedM,
      status: "done",
    });

    return { actualDistanceM, actualDurationS, matchConfidence, finalizeStatus: "done" };
  }
}
