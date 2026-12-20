import type {
  AcceptOfferResponse,
  CurrentOfferResponse,
  DeclineReason,
  DispatchCandidateSnapshot,
  DispatchChaosDto,
  DispatchConfigDto,
  DispatchMetricsResponse,
  DispatchSessionInspectResponse,
  DriverOfferDto,
  InvariantsReportResponse,
  OrderDto,
} from "@taxi/contracts";
import { haversineMeters } from "@taxi/geo";
import { Queue, Worker } from "bullmq";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import { withLease } from "../../platform/jobs/lease";
import type { AuthUser } from "../identity";
import type { OrderService } from "../orders";
import type { RealtimeService } from "../realtime";
import type { RoutingService } from "../routing";
import { driverStateKey, geoAvailKey, geoOnlineKey, type TrackingService } from "../tracking";
import {
  addExcludedDriver,
  cancelOtherPendingOffersForOrder,
  checkSqlInvariants,
  closeDispatchSession,
  computeDriverAcceptanceRate,
  ensureDispatchSession,
  findDispatchSession,
  findExpiredPendingOffers,
  findOfferById,
  findPendingOfferForDriver,
  findStalledActiveSessions,
  insertOffer,
  listOffersForOrder,
  markOfferAcceptedIfPending,
  type OfferRow,
  queryDispatchMetrics,
  toOfferRowDto,
  transitionPendingOffer,
  updateSessionWithFence,
} from "./dispatch.repository";
import {
  acquireOrderDispatchLock,
  claimDriverForOfferLua,
  dispatchMetricsBucketKey,
  driverOfferCooldownKey,
  releaseDriverFromOfferLua,
  releaseOrderDispatchLock,
} from "./lua";

const OFFER_GRACE_MS = 2_000;
const FRESHNESS_MAX_MS = 30_000;
const RECONCILE_INTERVAL_MS = 10_000;

export type DispatchTestHooks = {
  afterCandidateSearch?: (orderId: string) => Promise<void> | void;
  beforeAcceptCommit?: (offerId: string, driverId: string) => Promise<void> | void;
  beforeTimeoutUpdate?: (offerId: string) => Promise<void> | void;
};

type CandidateInfo = {
  driverId: string;
  vehicleId: string;
  vehicleClass: string;
  area: string;
  lat: number;
  lon: number;
  headingDeg: number | null;
  straightM: number;
  idleMin: number;
};

function parseRedisConnection(redisUrl: string): { host: string; port: number; db?: number; password?: string } {
  const u = new URL(redisUrl);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) } : {}),
    ...(u.password ? { password: u.password } : {}),
  };
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string };
  return e?.code === "23505";
}

function formatMinuteBucket(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

function extractAreaLabel(title: string | null | undefined): string | null {
  if (!title) return null;
  const parts = title.split(",").map((s) => s.trim());
  return parts[0] || null;
}

/**
 * Модуль диспетчеризации v1 (Фаза 8):
 * - оркестратор сессий (process manager) в PostgreSQL (`dispatch.dispatch_sessions`);
 * - генерация кандидатов по расширяющимся кольцам (`GEOSEARCH` + свежесть ≤ 30 с + исключения + cooldown);
 * - ранжирование по реальному ETA OSRM `/table` с `bearings` и бонусом за время простоя;
 * - захват водителя через Lua CAS (`online → offered`), блокировка диспетчера с compare-and-delete и fencing tokens;
 * - гарантия корректности в PostgreSQL (условные UPDATE + частичные UNIQUE-индексы);
 * - периодический сверщик (reconciler) Redis ↔ PostgreSQL под арендой лидерства.
 */
export class DispatchService {
  private config: DispatchConfigDto = {
    strategy: "sequential",
    offerTtlS: 15,
    radiiM: [1500, 3000, 5000],
    maxCandidates: 20,
    roundPauseS: 5,
    idleBonusWeight: 15,
    allowClassUpgrade: false,
    broadcastFanout: 3,
    declineCooldownS: 0,
  };

  private chaos: DispatchChaosDto = {
    lockTtlMs: 30_000,
    pauseBeforeAssignCommitMs: 0,
    dropOfferEvents: false,
    failRedisAfterAccept: false,
    skipOfferTimeoutJob: false,
  };

  private testHooks: DispatchTestHooks = {};
  private dispatchQueue: Queue<{ orderId: string; step: number }> | null = null;
  private dispatchWorker: Worker<{ orderId: string; step: number }> | null = null;
  private offerTimeoutQueue: Queue<{ offerId: string }> | null = null;
  private offerTimeoutWorker: Worker<{ offerId: string }> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconcilerFixes = 0;

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">,
    private readonly orders: OrderService,
    private readonly routing: RoutingService,
    private readonly realtime: RealtimeService,
    private readonly tracking: TrackingService,
  ) {
    // Подписываемся на outbox заказов (хореография → оркестратор диспетчеризации)
    this.orders.outbox.onQueueEvent(async (queue, ev) => {
      if (queue !== "dispatch") return;
      const status = ev.payload.status as string | undefined;
      if (ev.eventType === "order.created" || status === "searching") {
        await this.onOrderSearching(ev.aggregateId);
      } else if (status === "cancelled" || status === "no_drivers_found") {
        await this.onOrderTerminal(ev.aggregateId, status === "cancelled" ? "cancelled" : "failed");
      }
    });

    // Гонка №9: водитель ушёл с линии с pending-оффером → немедленно переводим в failed и ищем дальше
    this.tracking.onShiftEnded(async (driverId) => {
      await this.onDriverShiftEnded(driverId);
    });
  }

  getConfig(): DispatchConfigDto {
    return { ...this.config, radiiM: [...this.config.radiiM] };
  }

  updateConfig(patch: Partial<DispatchConfigDto>): DispatchConfigDto {
    this.config = { ...this.config, ...patch };
    return this.getConfig();
  }

  getChaos(): DispatchChaosDto {
    return { ...this.chaos };
  }

  updateChaos(patch: Partial<DispatchChaosDto>): DispatchChaosDto {
    this.chaos = { ...this.chaos, ...patch };
    return this.getChaos();
  }

  setTestHooks(hooks: DispatchTestHooks): void {
    this.testHooks = hooks;
  }

  startBackgroundWorkers(): void {
    const connection = parseRedisConnection(this.deps.config.redisUrl);
    if (!this.dispatchQueue) {
      this.dispatchQueue = new Queue<{ orderId: string; step: number }>("dispatch", { connection });
    }
    if (!this.dispatchWorker) {
      this.dispatchWorker = new Worker<{ orderId: string; step: number }>(
        "dispatch",
        async (job) => {
          await this.runDispatchStep(job.data.orderId);
        },
        { connection, concurrency: 8 },
      );
      this.dispatchWorker.on("error", (err) => this.deps.log.warn({ err }, "dispatch worker error"));
    }

    if (!this.offerTimeoutQueue) {
      this.offerTimeoutQueue = new Queue<{ offerId: string }>("offer-timeouts", { connection });
    }
    if (!this.offerTimeoutWorker) {
      this.offerTimeoutWorker = new Worker<{ offerId: string }>(
        "offer-timeouts",
        async (job) => {
          await this.expireOffer(job.data.offerId);
        },
        { connection, concurrency: 8 },
      );
      this.offerTimeoutWorker.on("error", (err) => this.deps.log.warn({ err }, "offer-timeout worker error"));
    }

    if (!this.reconcileTimer) {
      this.reconcileTimer = setInterval(() => {
        void this.reconcile().catch((err) => this.deps.log.warn({ err }, "dispatch reconciler error"));
      }, RECONCILE_INTERVAL_MS);
      this.reconcileTimer.unref();
    }
  }

  async stop(): Promise<void> {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    await this.dispatchWorker?.close().catch(() => undefined);
    await this.dispatchQueue?.close().catch(() => undefined);
    await this.offerTimeoutWorker?.close().catch(() => undefined);
    await this.offerTimeoutQueue?.close().catch(() => undefined);
    this.dispatchWorker = null;
    this.dispatchQueue = null;
    this.offerTimeoutWorker = null;
    this.offerTimeoutQueue = null;
  }

  private async bumpMetric(
    field: "offers" | "accepted" | "declined" | "expired" | "assigned" | "noDrivers",
  ): Promise<void> {
    const key = dispatchMetricsBucketKey(formatMinuteBucket(this.deps.clock.now()));
    await this.deps.redis
      .multi()
      .hincrby(key, field, 1)
      .expire(key, 2 * 86_400)
      .exec()
      .catch(() => undefined);
  }

  private async scheduleDispatchStep(orderId: string, stepKey: string, delayMs = 0): Promise<void> {
    if (this.dispatchQueue) {
      await this.dispatchQueue
        .add(
          "step",
          { orderId, step: Date.now() },
          {
            jobId: `${orderId}-${stepKey}`,
            delay: Math.max(0, Math.round(delayMs)),
            removeOnComplete: 200,
            removeOnFail: 200,
          },
        )
        .catch(() => undefined);
      return;
    }
    // В тестах без поднятых BullMQ-воркеров выполняем шаг напрямую (если без задержки)
    if (delayMs <= 0) {
      await this.runDispatchStep(orderId);
    }
  }

  private async scheduleOfferTimeout(offerId: string, delayMs: number): Promise<void> {
    if (this.chaos.skipOfferTimeoutJob) {
      return; // Хаос-режим: проверяем, что сверщик сам истечёт «сиротский» оффер
    }
    if (this.offerTimeoutQueue) {
      await this.offerTimeoutQueue
        .add(
          "offer-timeout",
          { offerId },
          { jobId: offerId, delay: Math.max(100, delayMs), removeOnComplete: 200, removeOnFail: 200 },
        )
        .catch(() => undefined);
    }
  }

  // --- Реакции оркестратора на события заказов и смен ---

  async onOrderSearching(orderId: string): Promise<void> {
    const orderRow = await this.orders.getOrderRowForDispatch(orderId).catch(() => null);
    if (orderRow?.status !== "searching") return;

    const now = this.deps.clock.now();
    await ensureDispatchSession(this.deps.sql, {
      orderId,
      initialRadiusM: this.config.radiiM[0] ?? 1500,
      strategy: this.config.strategy,
      excludedDriverIds: orderRow.excludedDriverIds ?? [],
      now,
    });
    await this.scheduleDispatchStep(orderId, `start-${orderRow.version}`, 0);
  }

  async onOrderTerminal(orderId: string, sessionStatus: "cancelled" | "failed"): Promise<void> {
    const now = this.deps.clock.now();
    const cancelled = await cancelOtherPendingOffersForOrder(this.deps.sql, orderId, null, now);
    await closeDispatchSession(this.deps.sql, orderId, sessionStatus, now);
    if (sessionStatus === "failed") {
      await this.bumpMetric("noDrivers");
    }

    for (const offer of cancelled) {
      await this.releaseDriverToOnline(offer.driverId, offer.id);
      await this.realtime.publishToUser("driver", offer.driverId, "offer.cancelled", {
        offerId: offer.id,
        orderId: offer.orderId,
        reason: "order_cancelled",
      });
    }
  }

  async onDriverShiftEnded(driverId: string): Promise<void> {
    const pending = await findPendingOfferForDriver(this.deps.sql, driverId);
    if (!pending) return;

    const now = this.deps.clock.now();
    const updated = await transitionPendingOffer(this.deps.sql, {
      offerId: pending.id,
      nextStatus: "failed",
      declineReason: "shift_ended",
      now,
    });
    if (!updated) return;

    await addExcludedDriver(this.deps.sql, pending.orderId, driverId, now);
    this.realtime.publishToRoom("admin", "admin:live", "admin.dispatch.event", {
      type: "offer.failed",
      orderId: pending.orderId,
      offerId: pending.id,
      driverId,
      reason: "shift_ended",
      at: now.toISOString(),
    });
    await this.scheduleDispatchStep(pending.orderId, `shift-end-${pending.id}`, 0);
  }

  // --- Основной шаг поиска кандидатов, ранжирования и отправки оффера ---

  async runDispatchStep(orderId: string): Promise<{ offered: number; round: number; radiusM: number }> {
    const lockToken = newId();
    const lock = await acquireOrderDispatchLock(this.deps.redis, orderId, lockToken, this.chaos.lockTtlMs);
    if (!lock.acquired) {
      return { offered: 0, round: 0, radiusM: 0 };
    }

    try {
      const [order, orderRow] = await Promise.all([
        this.orders.getOrderById(orderId).catch(() => null),
        this.orders.getOrderRowForDispatch(orderId).catch(() => null),
      ]);
      if (order?.status !== "searching") {
        if (order) {
          await closeDispatchSession(
            this.deps.sql,
            orderId,
            order.status === "cancelled" ? "cancelled" : order.status === "no_drivers_found" ? "failed" : "completed",
            this.deps.clock.now(),
          );
        }
        return { offered: 0, round: 0, radiusM: 0 };
      }

      const orderExcluded = orderRow?.excludedDriverIds ?? [];
      const now = this.deps.clock.now();
      const session =
        (await findDispatchSession(this.deps.sql, orderId)) ??
        (await ensureDispatchSession(this.deps.sql, {
          orderId,
          initialRadiusM: this.config.radiiM[0] ?? 1500,
          strategy: this.config.strategy,
          excludedDriverIds: orderExcluded,
          now,
        }));

      if (session.status !== "active") {
        return { offered: 0, round: session.round, radiusM: session.radiusM };
      }

      // При последовательной стратегии не рассылаем второй оффер, пока есть живой pending
      if (session.strategy === "sequential") {
        const activePending = await this.deps.sql<Array<{ id: string }>>`
          select id from dispatch.offers where order_id = ${orderId}::uuid and status = 'pending' limit 1
        `;
        if (activePending.length > 0) {
          return { offered: 0, round: session.round, radiusM: session.radiusM };
        }
      }

      const blockedRows = await this.deps.sql<Array<{ driverId: string }>>`
        select driver_id as "driverId" from dispatch.blocked_pairs where passenger_id = ${order.passengerId}::uuid
      `;
      const excluded = new Set([...session.excludedDriverIds, ...orderExcluded, ...blockedRows.map((r) => r.driverId)]);
      const roundIdx = Math.min(session.round - 1, this.config.radiiM.length - 1);
      const radiusM = this.config.radiiM[roundIdx] ?? 5000;

      // Эфемерный прогресс поиска пассажиру (анимация расширяющегося радара)
      await this.realtime.publishToUser(
        "passenger",
        order.passengerId,
        "order.search.progress",
        { orderId: order.id, round: session.round, radiusM },
        { durable: false },
      );

      // 1. Генерация кандидатов (GEOSEARCH + свежесть + фильтры)
      const candidates = await this.findCandidates(order, radiusM, excluded, now);

      if (this.testHooks.afterCandidateSearch) {
        await this.testHooks.afterCandidateSearch(orderId);
      }

      // 2. Ранжирование по реальному ETA OSRM /table с bearings + бонус за время простоя
      const ranked = await this.rankCandidates(candidates, order.pickup);

      if (ranked.length === 0) {
        // Нет кандидатов в текущем кольце → расширяем радиус и ждём паузу раунда
        const nextRound = session.round + 1;
        const nextRadiusM = this.config.radiiM[Math.min(nextRound - 1, this.config.radiiM.length - 1)] ?? radiusM;
        const nextAt = new Date(now.getTime() + this.config.roundPauseS * 1000);
        const acceptedFence = await updateSessionWithFence(this.deps.sql, {
          orderId,
          fence: lock.fence,
          round: nextRound,
          radiusM: nextRadiusM,
          offersDelta: 0,
          candidatesSnapshot: [],
          nextStepAt: nextAt,
        });
        if (acceptedFence) {
          await this.scheduleDispatchStep(orderId, `r${nextRound}-${lock.fence}`, this.config.roundPauseS * 1000);
        }
        return { offered: 0, round: session.round, radiusM };
      }

      const snapshot: DispatchCandidateSnapshot[] = ranked.map((r) => ({
        driverId: r.candidate.driverId,
        distanceM: r.distanceM,
        etaS: r.etaS,
        idleMin: r.candidate.idleMin,
        score: r.score,
        headingDeg: r.candidate.headingDeg,
      }));

      const maxToOffer = session.strategy === "broadcast" ? this.config.broadcastFanout : 1;
      let createdCount = 0;

      for (let i = 0; i < ranked.length && createdCount < maxToOffer; i++) {
        const entry = ranked[i];
        if (!entry) continue;
        const offerId = newId();

        // 3. Захват водителя в Redis (Lua CAS online → offered)
        const claimed = await claimDriverForOfferLua(this.deps.redis, {
          driverId: entry.candidate.driverId,
          area: entry.candidate.area,
          vehicleClass: entry.candidate.vehicleClass,
          offerId,
          orderId,
        });
        if (!claimed.ok) {
          continue; // Водителя уже перехватил другой заказ — берём следующего
        }

        const expiresAt = new Date(now.getTime() + this.config.offerTtlS * 1000);

        try {
          const offer = await insertOffer(this.deps.sql, {
            id: offerId,
            orderId,
            driverId: entry.candidate.driverId,
            vehicleId: entry.candidate.vehicleId,
            round: session.round,
            rank: i + 1,
            etaS: entry.etaS,
            distanceM: entry.distanceM,
            score: entry.score,
            fence: lock.fence,
            createdAt: now,
            expiresAt,
          });

          createdCount += 1;
          await this.bumpMetric("offers");

          // Ставим отложенный таймаут оффера на expiresAt + 2 с
          await this.scheduleOfferTimeout(offer.id, this.config.offerTtlS * 1000 + OFFER_GRACE_MS);

          // Уведомляем водителя (если не включён хаос-флаг потери событий)
          if (!this.chaos.dropOfferEvents) {
            const payload = this.buildDriverOfferDto(offer, order, now);
            await this.realtime.publishToUser("driver", offer.driverId, "offer.created", payload);
          }

          this.realtime.publishToRoom("admin", "admin:live", "admin.dispatch.event", {
            type: "offer.created",
            orderId,
            offerId: offer.id,
            driverId: offer.driverId,
            round: session.round,
            rank: i + 1,
            etaS: entry.etaS,
            score: entry.score,
            fence: lock.fence,
            at: now.toISOString(),
          });
        } catch (err) {
          // Индекс-гарантия отверг вставку (например, редкий конфликт) — возвращаем водителя в online
          await this.releaseDriverToOnline(entry.candidate.driverId, offerId);
          if (!isUniqueViolation(err)) {
            this.deps.log.warn({ err, orderId, driverId: entry.candidate.driverId }, "ошибка создания оффера");
          }
        }
      }

      const fenceApplied = await updateSessionWithFence(this.deps.sql, {
        orderId,
        fence: lock.fence,
        round: createdCount > 0 ? session.round : session.round + 1,
        radiusM:
          createdCount > 0
            ? radiusM
            : (this.config.radiiM[Math.min(session.round, this.config.radiiM.length - 1)] ?? radiusM),
        offersDelta: createdCount,
        candidatesSnapshot: snapshot,
        nextStepAt:
          createdCount > 0
            ? new Date(now.getTime() + this.config.offerTtlS * 1000 + OFFER_GRACE_MS + 3_000)
            : new Date(now.getTime() + this.config.roundPauseS * 1000),
      });

      if (!fenceApplied) {
        this.deps.log.warn({ orderId, fence: lock.fence }, "dispatch step rejected by fencing token");
      } else if (createdCount === 0) {
        await this.scheduleDispatchStep(
          orderId,
          `retry-${session.round + 1}-${lock.fence}`,
          this.config.roundPauseS * 1000,
        );
      }

      return { offered: createdCount, round: session.round, radiusM };
    } finally {
      await releaseOrderDispatchLock(this.deps.redis, orderId, lockToken).catch(() => undefined);
    }
  }

  private async findCandidates(
    order: OrderDto,
    radiusM: number,
    excluded: Set<string>,
    now: Date,
  ): Promise<CandidateInfo[]> {
    const area = this.deps.config.serviceArea;
    const classes =
      this.config.allowClassUpgrade && order.vehicleClass === "econom" ? ["econom", "comfort"] : [order.vehicleClass];

    const seen = new Set<string>();
    const rawIds: Array<{ driverId: string; straightM: number }> = [];

    for (const cls of classes) {
      const geoRes = (await this.deps.redis.call(
        "GEOSEARCH",
        geoAvailKey(area, cls),
        "FROMLONLAT",
        String(order.pickup.lon),
        String(order.pickup.lat),
        "BYRADIUS",
        String(radiusM),
        "m",
        "ASC",
        "COUNT",
        String(this.config.maxCandidates),
        "WITHDIST",
      )) as Array<[string, string]>;

      for (const [driverId, distStr] of geoRes) {
        if (seen.has(driverId) || excluded.has(driverId)) continue;
        seen.add(driverId);
        rawIds.push({ driverId, straightM: Math.round(Number(distStr)) });
      }
    }

    if (rawIds.length === 0) return [];

    const pipe = this.deps.redis.pipeline();
    for (const r of rawIds) {
      pipe.hgetall(driverStateKey(r.driverId));
      pipe.exists(driverOfferCooldownKey(r.driverId));
    }
    const results = (await pipe.exec()) ?? [];

    const nowMs = now.getTime();
    const candidates: CandidateInfo[] = [];

    for (let i = 0; i < rawIds.length; i++) {
      const item = rawIds[i];
      if (!item) continue;
      const stateRaw = (results[i * 2]?.[1] ?? {}) as Record<string, string>;
      const hasCooldown = Number(results[i * 2 + 1]?.[1] ?? 0) === 1;
      if (hasCooldown) continue;

      if (stateRaw.status !== "online" || !stateRaw.vehicleId) continue;
      const receivedAtMs = Number(stateRaw.receivedAtMs ?? 0);
      if (receivedAtMs > 0 && nowMs - receivedAtMs > FRESHNESS_MAX_MS) continue;

      const lat = Number(stateRaw.lat ?? 0);
      const lon = Number(stateRaw.lon ?? 0);
      if (lat === 0 && lon === 0) continue;

      const speedMps = Number(stateRaw.speedMps ?? 0);
      const headingRaw = Number(stateRaw.headingDeg ?? NaN);
      const headingDeg = speedMps >= 1.5 && Number.isFinite(headingRaw) ? headingRaw : null;

      const startedAtMs = stateRaw.startedAt ? new Date(stateRaw.startedAt).getTime() : nowMs;
      const idleMin = Math.max(0, Math.round(((nowMs - startedAtMs) / 60_000) * 10) / 10);

      candidates.push({
        driverId: item.driverId,
        vehicleId: stateRaw.vehicleId,
        vehicleClass: stateRaw.vehicleClass || order.vehicleClass,
        area: stateRaw.area || area,
        lat,
        lon,
        headingDeg,
        straightM: item.straightM,
        idleMin,
      });
    }

    return candidates.slice(0, this.config.maxCandidates);
  }

  private async rankCandidates(
    candidates: CandidateInfo[],
    pickup: { lat: number; lon: number },
  ): Promise<Array<{ candidate: CandidateInfo; etaS: number; distanceM: number; score: number }>> {
    if (candidates.length === 0) return [];

    let etas: Array<{ durationS: number | null; distanceM: number | null }>;
    try {
      etas = await this.routing.computeEtaToPickup(
        candidates.map((c) => ({ lat: c.lat, lon: c.lon })),
        pickup,
        candidates.map((c) => c.headingDeg),
      );
    } catch {
      // Fallback на оценку по прямой, если OSRM временно недоступен
      etas = candidates.map((c) => {
        const d = Math.round(haversineMeters({ lat: c.lat, lon: c.lon }, pickup) * 1.35);
        return { distanceM: d, durationS: Math.max(30, Math.round(d / 8.5)) };
      });
    }

    const ranked: Array<{ candidate: CandidateInfo; etaS: number; distanceM: number; score: number }> = [];
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const cell = etas[i];
      if (!candidate || !cell || cell.durationS === null || cell.distanceM === null) continue;
      const idleBonus = this.config.idleBonusWeight * Math.min(candidate.idleMin, 20);
      const score = Math.round((cell.durationS - idleBonus) * 100) / 100;
      ranked.push({
        candidate,
        etaS: cell.durationS,
        distanceM: cell.distanceM,
        score,
      });
    }

    ranked.sort((a, b) => a.score - b.score || a.etaS - b.etaS);
    return ranked;
  }

  // --- Действия водителя по офферу ---

  async getCurrentOffer(driverId: string): Promise<CurrentOfferResponse> {
    const [pending, acceptanceRate] = await Promise.all([
      findPendingOfferForDriver(this.deps.sql, driverId),
      computeDriverAcceptanceRate(this.deps.sql, driverId),
    ]);
    if (!pending) return { offer: null, acceptanceRate };
    const order = await this.orders.getOrderById(pending.orderId).catch(() => null);
    if (!order) return { offer: null, acceptanceRate };
    return {
      offer: this.buildDriverOfferDto(pending, order, this.deps.clock.now()),
      acceptanceRate,
    };
  }

  async acceptOffer(actor: AuthUser, offerId: string): Promise<AcceptOfferResponse> {
    const existing = await findOfferById(this.deps.sql, offerId);
    if (!existing || existing.driverId !== actor.id) {
      throw new DomainError("NOT_FOUND", "Оффер не найден", 404);
    }

    // Идемпотентный повтор принятия тем же водителем → 200 с тем же заказом (гонка №4)
    if (existing.status === "accepted") {
      const order = await this.waitForAssignedOrder(actor, existing.orderId);
      return { order };
    }

    if (existing.status === "expired") {
      throw new DomainError("OFFER_EXPIRED", "Время на принятие оффера вышло", 410);
    }
    if (existing.status === "cancelled") {
      throw new DomainError("ORDER_NO_LONGER_AVAILABLE", "Заказ уже недоступен или назначен другому водителю", 409);
    }
    if (existing.status !== "pending") {
      throw new DomainError("OFFER_NOT_PENDING", `Оффер уже в статусе ${existing.status}`, 409);
    }

    // Точка инъекции / хаос-пауза перед коммитом принятия (гонки №2, №3, №10)
    if (this.chaos.pauseBeforeAssignCommitMs > 0) {
      await new Promise((r) => setTimeout(r, this.chaos.pauseBeforeAssignCommitMs));
    }
    if (this.testHooks.beforeAcceptCommit) {
      await this.testHooks.beforeAcceptCommit(offerId, actor.id);
    }

    const now = this.deps.clock.now();
    // 1. Условный UPDATE оффера: pending → accepted, проверяем дедлайн + 2 с
    let accepted: OfferRow | null = null;
    try {
      accepted = await markOfferAcceptedIfPending(this.deps.sql, {
        offerId,
        driverId: actor.id,
        now,
        graceMs: OFFER_GRACE_MS,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        // Индекс `offers_one_accepted_per_order_uidx` остановил второе принятие (гонка №10)
        await transitionPendingOffer(this.deps.sql, { offerId, nextStatus: "cancelled", now });
        await this.releaseDriverToOnline(actor.id, offerId);
        throw new DomainError("ORDER_NO_LONGER_AVAILABLE", "Заказ уже назначен другому водителю", 409);
      }
      throw err;
    }

    if (!accepted) {
      const fresh = await findOfferById(this.deps.sql, offerId);
      if (fresh?.status === "accepted") {
        const order = await this.waitForAssignedOrder(actor, fresh.orderId);
        return { order };
      }
      if (fresh?.status === "pending" && fresh.expiresAt.getTime() + OFFER_GRACE_MS < now.getTime()) {
        await this.expireOffer(offerId);
        throw new DomainError("OFFER_EXPIRED", "Время на принятие оффера вышло", 410);
      }
      if (fresh?.status === "expired") {
        throw new DomainError("OFFER_EXPIRED", "Время на принятие оффера вышло", 410);
      }
      throw new DomainError("ORDER_NO_LONGER_AVAILABLE", "Оффер больше не активен", 409);
    }

    // 2. Переход заказа `searching → driver_assigned` через OrderService (версия + уникальный индекс водителя)
    let assignedOrder: OrderDto;
    try {
      assignedOrder = await this.orders.assignDriver(accepted.orderId, actor.id, { type: "system", id: null });
    } catch (err) {
      // Заказ успел отмениться или уйти другому водителю → компенсируем оффер в cancelled и освобождаем водителя
      await this.deps.sql`
        update dispatch.offers set status = 'cancelled', responded_at = ${now}
        where id = ${offerId}::uuid
      `;
      await this.releaseDriverToOnline(actor.id, offerId);
      if (err instanceof DomainError && (err.statusCode === 409 || err.code === "INVALID_STATE_TRANSITION")) {
        throw new DomainError("ORDER_NO_LONGER_AVAILABLE", "Заказ уже недоступен (отменён или назначен)", 409);
      }
      throw err;
    }

    // 3. Закрываем сессию и отменяем конкурирующие офферы (в broadcast-режиме)
    await closeDispatchSession(this.deps.sql, accepted.orderId, "completed", now);
    const superseded = await cancelOtherPendingOffersForOrder(this.deps.sql, accepted.orderId, offerId, now);
    for (const other of superseded) {
      await this.releaseDriverToOnline(other.driverId, other.id);
      await this.realtime.publishToUser("driver", other.driverId, "offer.cancelled", {
        offerId: other.id,
        orderId: other.orderId,
        reason: "superseded",
      });
    }

    // 4. Синхронизируем Redis `offered → assigned` (или имитируем сбой Redis в хаос-режиме)
    if (this.chaos.failRedisAfterAccept) {
      await this.deps.redis.hset(driverStateKey(actor.id), "status", "offered", "offerId", offerId);
    } else {
      await this.transitionDriverToAssigned(actor.id, offerId, assignedOrder.id);
    }

    // Повышаем частоту GPS-отчётов назначенного водителя до 1 с (подготовка к Фазе 9)
    await this.realtime.publishToUser(
      "driver",
      actor.id,
      "driver.config",
      { sendIntervalMs: 1000, reason: "order_assigned", orderId: assignedOrder.id },
      { durable: false },
    );

    await this.bumpMetric("accepted");
    await this.bumpMetric("assigned");

    this.realtime.publishToRoom("admin", "admin:live", "admin.dispatch.event", {
      type: "offer.accepted",
      orderId: assignedOrder.id,
      offerId,
      driverId: actor.id,
      at: now.toISOString(),
    });

    return { order: assignedOrder };
  }

  async declineOffer(actor: AuthUser, offerId: string, reason: DeclineReason): Promise<void> {
    const existing = await findOfferById(this.deps.sql, offerId);
    if (!existing || existing.driverId !== actor.id) {
      throw new DomainError("NOT_FOUND", "Оффер не найден", 404);
    }
    if (existing.status === "declined") return;
    if (existing.status !== "pending") {
      throw new DomainError("OFFER_NOT_PENDING", `Оффер уже в статусе ${existing.status}`, 409);
    }

    const now = this.deps.clock.now();
    const updated = await transitionPendingOffer(this.deps.sql, {
      offerId,
      nextStatus: "declined",
      declineReason: reason,
      now,
    });
    if (!updated) return;

    await this.releaseDriverToOnline(actor.id, offerId);
    if (this.config.declineCooldownS > 0) {
      await this.deps.redis.set(driverOfferCooldownKey(actor.id), "1", "EX", this.config.declineCooldownS);
    }

    await addExcludedDriver(this.deps.sql, updated.orderId, actor.id, now);
    await this.bumpMetric("declined");

    this.realtime.publishToRoom("admin", "admin:live", "admin.dispatch.event", {
      type: "offer.declined",
      orderId: updated.orderId,
      offerId,
      driverId: actor.id,
      reason,
      at: now.toISOString(),
    });

    await this.scheduleDispatchStep(updated.orderId, `decline-${offerId}`, 0);
  }

  async expireOffer(offerId: string): Promise<boolean> {
    if (this.testHooks.beforeTimeoutUpdate) {
      await this.testHooks.beforeTimeoutUpdate(offerId);
    }

    const now = this.deps.clock.now();
    const updated = await transitionPendingOffer(this.deps.sql, {
      offerId,
      nextStatus: "expired",
      now,
    });
    if (!updated) return false;

    await this.releaseDriverToOnline(updated.driverId, offerId);
    await addExcludedDriver(this.deps.sql, updated.orderId, updated.driverId, now);
    await this.bumpMetric("expired");

    await this.realtime.publishToUser("driver", updated.driverId, "offer.cancelled", {
      offerId: updated.id,
      orderId: updated.orderId,
      reason: "expired",
    });

    this.realtime.publishToRoom("admin", "admin:live", "admin.dispatch.event", {
      type: "offer.expired",
      orderId: updated.orderId,
      offerId,
      driverId: updated.driverId,
      at: now.toISOString(),
    });

    await this.scheduleDispatchStep(updated.orderId, `expire-${offerId}`, 0);
    return true;
  }

  // --- Сверка (Reconciler) Redis ↔ PostgreSQL ---

  async reconcile(): Promise<{ fixes: number; details: string[] }> {
    const details: string[] = [];
    const run = await withLease(this.deps.redis, "reconciler:dispatch", 10_000, async () => {
      const now = this.deps.clock.now();

      // 1. Сиротские просроченные pending-офферы (expires_at + 5 с < now)
      const orphanCutoff = new Date(now.getTime() - 5_000);
      const expiredOffers = await findExpiredPendingOffers(this.deps.sql, orphanCutoff, 50);
      for (const offer of expiredOffers) {
        const did = await this.expireOffer(offer.id);
        if (did) {
          details.push(`reconciled: expired orphan offer ${offer.id}`);
          this.deps.log.warn({ offerId: offer.id, orderId: offer.orderId }, "reconciled: expired orphan offer");
        }
      }

      // 2. Сверяем онлайн-водителей в Redis с PostgreSQL (offered без pending-оффера; assigned ↔ активный заказ)
      const area = this.deps.config.serviceArea;
      const onlineIds = await this.deps.redis.zrange(geoOnlineKey(area), 0, -1);
      if (onlineIds.length > 0) {
        const pendingRows = await this.deps.sql<Array<{ driverId: string }>>`
            select driver_id as "driverId" from dispatch.offers where status = 'pending'
          `;
        const activeOrderRows = await this.deps.sql<Array<{ driverId: string; orderId: string; status: string }>>`
            select driver_id as "driverId", id as "orderId", status
            from orders.orders
            where driver_id is not null and status in ('driver_assigned', 'driver_arrived', 'in_progress')
          `;
        const hasPending = new Set(pendingRows.map((r) => r.driverId));
        const activeByDriver = new Map(activeOrderRows.map((r) => [r.driverId, r]));

        for (const driverId of onlineIds) {
          const st = await this.deps.redis.hgetall(driverStateKey(driverId));
          const redisStatus = st.status;
          const activeOrder = activeByDriver.get(driverId);

          if (activeOrder && redisStatus !== "assigned" && redisStatus !== "on_trip") {
            await this.tracking.setDriverOrderStatus(
              driverId,
              activeOrder.status === "in_progress" ? "on_trip" : "assigned",
              activeOrder.orderId,
            );
            details.push(
              `reconciled: driver ${driverId} ${redisStatus} → assigned (active order ${activeOrder.orderId})`,
            );
            this.deps.log.warn(
              { driverId, redisStatus, orderId: activeOrder.orderId },
              "reconciled: driver Redis → assigned",
            );
          } else if (!activeOrder && redisStatus === "offered" && !hasPending.has(driverId)) {
            await this.releaseDriverToOnline(driverId, null);
            details.push(`reconciled: driver ${driverId} offered → online (no pending offer)`);
            this.deps.log.warn({ driverId }, "reconciled: driver offered → online");
          } else if (!activeOrder && (redisStatus === "assigned" || redisStatus === "on_trip")) {
            await this.tracking.setDriverOrderStatus(driverId, "online", null);
            details.push(`reconciled: driver ${driverId} ${redisStatus} → online (no active order)`);
            this.deps.log.warn({ driverId, redisStatus }, "reconciled: driver assigned → online");
          }
        }
      }

      // 3. Зависшие активные сессии без pending-оффера и без задачи
      const stalled = await findStalledActiveSessions(this.deps.sql, now, 30);
      for (const s of stalled) {
        await this.scheduleDispatchStep(s.orderId, `reconcile-${now.getTime()}`, 0);
        details.push(`reconciled: resumed stalled session ${s.orderId}`);
        this.deps.log.warn({ orderId: s.orderId }, "reconciled: resumed stalled session");
      }
    });

    if (!run.acquired) return { fixes: 0, details: [] };
    this.reconcilerFixes += details.length;
    return { fixes: details.length, details };
  }

  // --- Инспектор, метрики и проверка инвариантов ---

  async getSessionInspect(orderId: string): Promise<DispatchSessionInspectResponse> {
    const session = await findDispatchSession(this.deps.sql, orderId);
    if (!session) throw new DomainError("NOT_FOUND", "Сессия диспетчеризации не найдена", 404);
    const offers = await listOffersForOrder(this.deps.sql, orderId);
    return {
      session: {
        orderId: session.orderId,
        status: session.status,
        round: session.round,
        radiusM: session.radiusM,
        excludedDriverIds: session.excludedDriverIds,
        offersCount: session.offersCount,
        strategy: session.strategy,
        fence: session.fence,
        version: session.version,
        startedAt: session.startedAt.toISOString(),
        completedAt: session.completedAt ? session.completedAt.toISOString() : null,
        nextStepAt: session.nextStepAt ? session.nextStepAt.toISOString() : null,
        candidates: session.candidatesSnapshot,
      },
      offers: offers.map(toOfferRowDto),
    };
  }

  async getMetrics(windowParam = "1h"): Promise<DispatchMetricsResponse> {
    const hours = windowParam === "24h" ? 24 : windowParam === "6h" ? 6 : 1;
    const since = new Date(this.deps.clock.now().getTime() - hours * 3600_000);
    const agg = await queryDispatchMetrics(this.deps.sql, since);
    return {
      window: windowParam,
      ...agg,
      reconcilerFixes: this.reconcilerFixes,
    };
  }

  async checkInvariants(): Promise<InvariantsReportResponse> {
    const now = this.deps.clock.now();
    const violations = await checkSqlInvariants(this.deps.sql, now);

    // Дополнительно проверяем согласованность Redis для водителей на линии
    const area = this.deps.config.serviceArea;
    const onlineIds = await this.deps.redis.zrange(geoOnlineKey(area), 0, -1);
    if (onlineIds.length > 0) {
      const pendingRows = await this.deps.sql<Array<{ driverId: string }>>`
        select driver_id as "driverId" from dispatch.offers where status = 'pending'
      `;
      const activeRows = await this.deps.sql<Array<{ driverId: string }>>`
        select driver_id as "driverId" from orders.orders
        where driver_id is not null and status in ('driver_assigned', 'driver_arrived', 'in_progress')
      `;
      const hasPending = new Set(pendingRows.map((r) => r.driverId));
      const hasActive = new Set(activeRows.map((r) => r.driverId));

      for (const driverId of onlineIds) {
        const st = await this.deps.redis.hgetall(driverStateKey(driverId));
        if (hasActive.has(driverId) && st.status !== "assigned" && st.status !== "on_trip") {
          violations.push(
            `Рассогласование Redis: у водителя ${driverId} активный заказ в PG, но в Redis статус ${st.status}`,
          );
        }
        if (st.status === "offered" && !hasPending.has(driverId)) {
          violations.push(`Рассогласование Redis: водитель ${driverId} в статусе offered без pending-оффера в PG`);
        }
      }
    }

    return {
      ok: violations.length === 0,
      violations,
      checkedAt: now.toISOString(),
    };
  }

  // --- Вспомогательные методы ---

  private async waitForAssignedOrder(actor: AuthUser, orderId: string): Promise<OrderDto> {
    for (let i = 0; i < 15; i++) {
      const order = await this.orders.getOrderById(orderId);
      if (order && order.driverId === actor.id) return order;
      await new Promise((r) => setTimeout(r, 20));
    }
    return this.orders.getOrderForActor(actor, orderId);
  }

  private async releaseDriverToOnline(driverId: string, expectedOfferId: string | null): Promise<void> {
    const st = await this.deps.redis.hgetall(driverStateKey(driverId));
    if (!st.status) return;
    await releaseDriverFromOfferLua(this.deps.redis, {
      driverId,
      area: st.area || this.deps.config.serviceArea,
      vehicleClass: st.vehicleClass || "econom",
      expectedOfferId,
      nextStatus: "online",
      nowMs: this.deps.clock.now().getTime(),
    });
  }

  private async transitionDriverToAssigned(driverId: string, offerId: string, orderId: string): Promise<void> {
    const st = await this.deps.redis.hgetall(driverStateKey(driverId));
    if (!st.status) return;
    await releaseDriverFromOfferLua(this.deps.redis, {
      driverId,
      area: st.area || this.deps.config.serviceArea,
      vehicleClass: st.vehicleClass || "econom",
      expectedOfferId: offerId,
      nextStatus: "assigned",
      orderId,
      nowMs: this.deps.clock.now().getTime(),
    });
  }

  private buildDriverOfferDto(offer: OfferRow, order: OrderDto, now: Date): DriverOfferDto {
    return {
      offerId: offer.id,
      orderId: offer.orderId,
      status: offer.status,
      round: offer.round,
      rank: offer.rank,
      vehicleClass: order.vehicleClass,
      priceMinor: order.priceMinor,
      currency: order.currency,
      pickup: {
        // До принятия показываем улицу/название точки подачи без подъезда и комментария (политика приватности)
        street:
          extractAreaLabel(order.pickup.title) ?? `${order.pickup.lat.toFixed(4)}, ${order.pickup.lon.toFixed(4)}`,
        lat: order.pickup.lat,
        lon: order.pickup.lon,
        distanceM: offer.distanceM,
        etaS: offer.etaS,
      },
      // Примерная зона назначения (улица/район без точного дома) против cherry-picking
      dropoffArea: extractAreaLabel(order.dropoff.title),
      createdAt: offer.createdAt.toISOString(),
      expiresAt: offer.expiresAt.toISOString(),
      serverTime: now.toISOString(),
    };
  }
}
