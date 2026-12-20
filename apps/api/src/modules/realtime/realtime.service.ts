import type { Server as HttpServer } from "node:http";
import { createAdapter } from "@socket.io/redis-adapter";
import {
  type AckResponse,
  type AdminNoticeBody,
  type AdminNoticeResponse,
  type AdminRealtimeStatsResponse,
  AuthRefreshCommand,
  DevEchoCommand,
  type RealtimeEnvelope,
  type RealtimeNamespace,
  type RealtimeSnapshotResponse,
  TimeSyncCommand,
  type UserRole,
} from "@taxi/contracts";
import { Redis } from "ioredis";
import { type Namespace, type Socket, Server as SocketIoServer } from "socket.io";
import type { z } from "zod";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import { waitForRedis } from "../../platform/redis";
import { type AuthService, type AuthUser, type DriversService, listActiveUserIdsByRole } from "../identity";
import { type CommandContext, executeIdempotentCommand } from "./commands";
import {
  countUnreadNotifications,
  insertBroadcast,
  insertNotification,
  markAllNotificationsRead,
  markNotificationRead,
} from "./notifications.repository";
import { isOriginAllowed } from "./origin-check";
import { getAdminRealtimeStats, markSocketConnected, markSocketDisconnected, runPresenceSweep } from "./presence";
import { SocketRateLimiter } from "./rate-limiter";
import { appendDurableEvent, readCurrentSeq, readMissedEvents, streamName, trimUserStream } from "./stream";

type SocketData = {
  user: AuthUser;
  ns: RealtimeNamespace;
  expiresAt: Date;
  tabId: string;
  rateLimiter: SocketRateLimiter;
  refreshTimer?: ReturnType<typeof setTimeout>;
  expireTimer?: ReturnType<typeof setTimeout>;
};

type CommandRegistration = {
  namespaces: RealtimeNamespace[];
  schema: z.ZodType<{ commandId: string }>;
  handler: (payload: never, ctx: CommandContext, socket: Socket) => Promise<Record<string, unknown>>;
};

export type VolatileSocketHandler = (socket: Socket, user: AuthUser, rawPayload: unknown) => void | Promise<void>;

const ALL_NAMESPACES: RealtimeNamespace[] = ["passenger", "driver", "admin"];

function requiredRoleForNamespace(ns: RealtimeNamespace): UserRole {
  return ns;
}

/**
 * Модуль реалтайм-транспорта (Фаза 5):
 * - Socket.IO v4 (транспорт только websocket) поверх HTTP-сервера Fastify;
 * - три namespace (/passenger, /driver, /admin) с middleware проверки JWT EdDSA, denylist и роли;
 * - защита от CSWSH (проверка Origin в allowRequest), maxHttpBufferSize = 16 КБ, per-socket token bucket;
 * - @socket.io/redis-adapter (два отдельных клиента pub/sub) для работы за балансировщиком nginx на N инстансах;
 * - нумерованные важные события через Lua (INCR + XADD MAXLEN ~ 200) с досылкой и resync;
 * - присутствие (presence) с 45 с grace-таймерами в ZSET и уборкой упавших инстансов под leader lease;
 * - идемпотентные клиентские команды с commandId + ack.
 */
export class RealtimeService {
  private io: SocketIoServer | null = null;
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;
  private sweeperTimer: ReturnType<typeof setInterval> | null = null;
  private ackDelayMs = 0;
  private readonly commands = new Map<string, CommandRegistration>();
  private readonly volatileHandlers = new Map<string, Map<RealtimeNamespace, VolatileSocketHandler>>();

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">,
    private readonly auth: AuthService,
    private readonly drivers: DriversService,
  ) {
    this.registerBuiltInCommands();
  }

  private registerBuiltInCommands(): void {
    this.registerCommand("system.time.sync", ALL_NAMESPACES, TimeSyncCommand, async () => ({
      serverTime: this.deps.clock.now().toISOString(),
      serverMs: this.deps.clock.now().getTime(),
    }));

    this.registerCommand("dev.echo", ALL_NAMESPACES, DevEchoCommand, async (payload) => ({
      text: payload.text,
      instanceId: this.deps.config.instanceId,
      serverTime: this.deps.clock.now().toISOString(),
    }));

    this.registerCommand("auth.refresh", ALL_NAMESPACES, AuthRefreshCommand, async (payload, _ctx, socket) => {
      const data = socket.data as SocketData;
      const verified = await this.auth.authenticateWithExpiry(payload.token);
      if (verified.user.id !== data.user.id || verified.user.sid !== data.user.sid) {
        throw new DomainError("FORBIDDEN", "Токен принадлежит другому пользователю или сессии", 403);
      }
      if (!verified.user.roles.includes(requiredRoleForNamespace(data.ns))) {
        throw new DomainError("FORBIDDEN", `Роль «${data.ns}» отозвана`, 403);
      }
      data.user = verified.user;
      data.expiresAt = verified.expiresAt;
      this.scheduleTokenLifecycleTimers(socket);
      return { ok: true, expiresAt: verified.expiresAt.toISOString() };
    });
  }

  registerCommand<TSchema extends z.ZodType<{ commandId: string }>>(
    type: string,
    namespaces: RealtimeNamespace[],
    schema: TSchema,
    handler: (payload: z.infer<TSchema>, ctx: CommandContext, socket: Socket) => Promise<Record<string, unknown>>,
  ): void {
    this.commands.set(type, {
      namespaces,
      schema,
      handler: handler as CommandRegistration["handler"],
    });
  }

  /** Для высокочастотных эфемерных входящих событий (например, GPS-координат в Фазе 6). */
  registerVolatileHandler(type: string, ns: RealtimeNamespace, handler: VolatileSocketHandler): void {
    let byNs = this.volatileHandlers.get(type);
    if (!byNs) {
      byNs = new Map();
      this.volatileHandlers.set(type, byNs);
    }
    byNs.set(ns, handler);
  }

  setDevAckDelayMs(ms: number): void {
    this.ackDelayMs = Math.max(0, Math.min(15_000, ms));
  }

  getDevAckDelayMs(): number {
    return this.ackDelayMs;
  }

  async attach(httpServer: HttpServer): Promise<SocketIoServer> {
    if (this.io) return this.io;

    const io = new SocketIoServer(httpServer, {
      transports: ["websocket"],
      pingInterval: this.deps.config.realtime.pingIntervalMs,
      pingTimeout: this.deps.config.realtime.pingTimeoutMs,
      maxHttpBufferSize: this.deps.config.realtime.maxPayloadBytes,
      allowRequest: (req, callback) => {
        const origin = req.headers.origin;
        if (!isOriginAllowed(origin, this.deps.config.auth.allowedOrigins)) {
          this.deps.log.warn({ origin }, "WS рукопожатие отклонено: запрещённый Origin");
          callback("ORIGIN_NOT_ALLOWED", false);
          return;
        }
        callback(null, true);
      },
    });

    if (this.deps.config.realtime.redisAdapter) {
      // Отдельные соединения для Pub/Sub без commandTimeout и с очередью до ready (ADR 0029)
      const pubClient = new Redis(this.deps.config.redisUrl, {
        connectionName: `yc-${this.deps.config.instanceId}-pub`,
        maxRetriesPerRequest: null,
      });
      const subClient = new Redis(this.deps.config.redisUrl, {
        connectionName: `yc-${this.deps.config.instanceId}-sub`,
        maxRetriesPerRequest: null,
      });
      pubClient.on("error", (err) => this.deps.log.warn({ err: err.message }, "realtime redis pub error"));
      subClient.on("error", (err) => this.deps.log.warn({ err: err.message }, "realtime redis sub error"));
      await Promise.all([waitForRedis(pubClient, 10_000), waitForRedis(subClient, 10_000)]);
      io.adapter(createAdapter(pubClient, subClient));
      this.pubClient = pubClient;
      this.subClient = subClient;
    }

    this.io = io;

    for (const ns of ALL_NAMESPACES) {
      this.configureNamespace(io.of(`/${ns}`), ns);
    }

    this.startPresenceSweeper();
    return io;
  }

  private configureNamespace(nsp: Namespace, ns: RealtimeNamespace): void {
    nsp.use(async (socket, next) => {
      try {
        const authObj = (socket.handshake.auth ?? {}) as Record<string, unknown>;
        const token = typeof authObj.token === "string" ? authObj.token.trim() : "";
        if (!token) {
          const err = new Error("TOKEN_MISSING") as Error & { data?: Record<string, unknown> };
          err.data = { code: "TOKEN_MISSING", message: "Отсутствует access-токен" };
          return next(err);
        }

        const verified = await this.auth.authenticateWithExpiry(token);
        const reqRole = requiredRoleForNamespace(ns);
        if (!verified.user.roles.includes(reqRole)) {
          const err = new Error("FORBIDDEN") as Error & { data?: Record<string, unknown> };
          err.data = { code: "FORBIDDEN", message: `Для канала /${ns} требуется роль «${reqRole}»` };
          return next(err);
        }

        const tabId = typeof authObj.tabId === "string" && authObj.tabId.length > 0 ? authObj.tabId : newId();
        const sData: SocketData = {
          user: verified.user,
          ns,
          expiresAt: verified.expiresAt,
          tabId,
          rateLimiter: new SocketRateLimiter(40, 20, 5, this.deps.clock.now().getTime()),
        };
        socket.data = sData;
        return next();
      } catch (rawErr) {
        const code = rawErr instanceof DomainError ? rawErr.code : "TOKEN_INVALID";
        const message = rawErr instanceof DomainError ? rawErr.message : "Ошибка аутентификации WebSocket";
        const err = new Error(code) as Error & { data?: Record<string, unknown> };
        err.data = { code, message };
        return next(err);
      }
    });

    nsp.on("connection", (socket) => {
      void this.handleConnection(socket, ns);
    });
  }

  private scheduleTokenLifecycleTimers(socket: Socket): void {
    const data = socket.data as SocketData;
    if (data.refreshTimer) clearTimeout(data.refreshTimer);
    if (data.expireTimer) clearTimeout(data.expireTimer);

    const nowMs = this.deps.clock.now().getTime();
    const ttlMs = Math.max(0, data.expiresAt.getTime() - nowMs);
    // За 60 с до истечения (или за половину срока, если TTL < 120 с — удобно в dev/тестах) просим обновить токен
    const leadMs = ttlMs > 120_000 ? 60_000 : Math.floor(ttlMs / 2);
    const refreshInMs = Math.max(200, ttlMs - leadMs);

    data.refreshTimer = setTimeout(() => {
      if (!socket.connected) return;
      socket.emit("auth.refresh.required", { expiresAt: data.expiresAt.toISOString() });
    }, refreshInMs);
    data.refreshTimer.unref?.();

    data.expireTimer = setTimeout(() => {
      if (!socket.connected) return;
      socket.emit("session.revoked", { reason: "token_expired" });
      socket.disconnect(true);
    }, ttlMs + 5_000);
    data.expireTimer.unref?.();
  }

  private async handleConnection(socket: Socket, ns: RealtimeNamespace): Promise<void> {
    const data = socket.data as SocketData;
    const { user } = data;
    const now = this.deps.clock.now();

    await socket.join(`user:${user.id}`);
    await socket.join(`session:${user.sid}`);

    const presence = await markSocketConnected(this.deps.redis, {
      ns,
      userId: user.id,
      socketId: socket.id,
      instanceId: this.deps.config.instanceId,
      nowMs: now.getTime(),
    });

    // Уведомляем админку о статусе онлайн / числе вкладок
    this.emitPresenceChanged({
      userId: user.id,
      ns,
      online: true,
      connections: presence.connections,
    });

    this.scheduleTokenLifecycleTimers(socket);

    // Досылка пропущенных событий из Redis Stream (если клиент передал lastSeq)
    const authObj = (socket.handshake.auth ?? {}) as Record<string, unknown>;
    const rawLastSeq = authObj.lastSeq;
    const hasLastSeq = typeof rawLastSeq === "number" && Number.isFinite(rawLastSeq) && rawLastSeq >= 0;
    const currentSeq = await readCurrentSeq(this.deps.redis, ns, user.id);

    let resumed = false;
    let replayEvents: RealtimeEnvelope[] = [];
    let resyncReason: "gap" | "expired" | null = null;

    if (hasLastSeq) {
      const outcome = await readMissedEvents(this.deps.redis, ns, user.id, rawLastSeq);
      if (outcome.kind === "up_to_date") {
        resumed = true;
      } else if (outcome.kind === "replay") {
        resumed = true;
        replayEvents = outcome.events;
      } else {
        resyncReason = outcome.reason;
      }
    }

    socket.emit("system.hello", {
      instanceId: this.deps.config.instanceId,
      serverTime: now.toISOString(),
      sessionId: user.sid,
      resumed,
      streamSeq: currentSeq,
    });

    if (resyncReason) {
      socket.emit("system.resync.required", {
        stream: streamName(ns, user.id),
        reason: resyncReason,
      });
    } else {
      for (const env of replayEvents) {
        socket.emit(env.type, env);
      }
    }

    // Единая точка приёма входящих событий: per-socket rate limit + валидация + команды / volatile
    socket.onAny((eventName: string, rawPayload: unknown, ackCb?: unknown) => {
      const rl = data.rateLimiter.consume(this.deps.clock.now().getTime());
      if (!rl.allowed) {
        if (typeof ackCb === "function") {
          (ackCb as (resp: AckResponse) => void)({
            ok: false,
            error: { code: "RATE_LIMITED", message: "Слишком много WebSocket-событий в секунду" },
          });
        }
        if (rl.disconnect) {
          this.deps.log.warn({ userId: user.id, ns, socketId: socket.id }, "WS сокет отключён за флуд");
          socket.emit("system.error", { code: "RATE_LIMITED", message: "Превышен лимит событий — соединение закрыто" });
          socket.disconnect(true);
        }
        return;
      }

      const cmd = this.commands.get(eventName);
      if (cmd?.namespaces.includes(ns)) {
        void executeIdempotentCommand({
          redis: this.deps.redis,
          schema: cmd.schema,
          rawPayload,
          ackDelayMs: eventName === "dev.echo" ? this.ackDelayMs : 0,
          ctx: {
            userId: user.id,
            sessionId: user.sid,
            socketId: socket.id,
            instanceId: this.deps.config.instanceId,
          },
          handler: (validated, ctx) => cmd.handler(validated as never, ctx, socket),
        }).then(({ ack }) => {
          if (typeof ackCb === "function") {
            (ackCb as (resp: AckResponse) => void)(ack);
          }
        });
        return;
      }

      const volatileHandler = this.volatileHandlers.get(eventName)?.get(ns);
      if (volatileHandler) {
        void Promise.resolve(volatileHandler(socket, user, rawPayload)).catch((err) => {
          this.deps.log.warn({ err, eventName, userId: user.id }, "ошибка обработчика эфемерного WS-события");
        });
        return;
      }

      const violation = data.rateLimiter.recordProtocolViolation();
      if (typeof ackCb === "function") {
        (ackCb as (resp: AckResponse) => void)({
          ok: false,
          error: { code: "UNKNOWN_EVENT", message: `Неизвестное событие «${eventName}»` },
        });
      }
      if (violation.disconnect) {
        socket.disconnect(true);
      }
    });

    socket.on("disconnect", () => {
      if (data.refreshTimer) clearTimeout(data.refreshTimer);
      if (data.expireTimer) clearTimeout(data.expireTimer);
      void markSocketDisconnected(this.deps.redis, {
        ns,
        userId: user.id,
        socketId: socket.id,
        instanceId: this.deps.config.instanceId,
        nowMs: this.deps.clock.now().getTime(),
        graceMs: this.deps.config.realtime.presenceGraceMs,
      }).then((res) => {
        if (!res.graceScheduled) {
          this.emitPresenceChanged({
            userId: user.id,
            ns,
            online: true,
            connections: res.connections,
          });
        }
      });
    });
  }

  private emitPresenceChanged(payload: {
    userId: string;
    ns: RealtimeNamespace;
    online: boolean;
    connections: number;
  }): void {
    this.io?.of("/admin").emit("presence.changed", payload);
  }

  private startPresenceSweeper(): void {
    if (this.sweeperTimer) return;
    this.sweeperTimer = setInterval(() => {
      void this.runPresenceSweepOnce();
    }, 1_000);
    this.sweeperTimer.unref?.();
  }

  async runPresenceSweepOnce(): Promise<{ cleanedInstances: number; markedOffline: number }> {
    return runPresenceSweep({
      redis: this.deps.redis,
      clock: this.deps.clock,
      instanceId: this.deps.config.instanceId,
      graceMs: this.deps.config.realtime.presenceGraceMs,
      log: this.deps.log,
      onUserOffline: (ns, userId) => {
        this.emitPresenceChanged({ userId, ns, online: false, connections: 0 });
      },
    });
  }

  // --- Публичный издатель (RealtimePublisher) для всех остальных модулей ---

  async publishToUser(
    ns: RealtimeNamespace,
    userId: string,
    type: string,
    data: Record<string, unknown>,
    opts: { durable?: boolean; traceId?: string; duplicate?: boolean } = {},
  ): Promise<RealtimeEnvelope | null> {
    const durable = opts.durable ?? true;
    const nsp = this.io?.of(`/${ns}`);

    if (!durable) {
      nsp?.to(`user:${userId}`).emit(type, data);
      if (opts.duplicate) nsp?.to(`user:${userId}`).emit(type, data);
      return null;
    }

    const envelope = await appendDurableEvent(this.deps.redis, {
      ns,
      userId,
      type,
      data,
      ts: this.deps.clock.now(),
      traceId: opts.traceId,
    });

    nsp?.to(`user:${userId}`).emit(type, envelope);
    if (opts.duplicate) {
      nsp?.to(`user:${userId}`).emit(type, envelope);
    }
    return envelope;
  }

  publishToRoom(
    ns: RealtimeNamespace,
    room: string,
    type: string,
    data: Record<string, unknown>,
    opts: { volatile?: boolean } = {},
  ): void {
    const target = this.io?.of(`/${ns}`).to(room);
    if (!target) return;
    if (opts.volatile) {
      target.volatile.emit(type, data);
    } else {
      target.emit(type, data);
    }
  }

  /**
   * Паттерн «надёжный ящик + реалтайм-подсказка»:
   * сначала пишем уведомление в PostgreSQL (realtime.notifications), затем шлём notification.created по WS.
   */
  async notifyUser(
    ns: RealtimeNamespace,
    userId: string,
    input: { kind: string; title: string; body: string; payload?: Record<string, unknown>; traceId?: string },
  ): Promise<{ notificationId: string; envelope: RealtimeEnvelope | null }> {
    const id = newId();
    const now = this.deps.clock.now();
    await insertNotification(this.deps.sql, {
      id,
      userId,
      ns,
      kind: input.kind,
      title: input.title,
      body: input.body,
      payload: input.payload,
      now,
    });

    const envelope = await this.publishToUser(
      ns,
      userId,
      "notification.created",
      {
        notificationId: id,
        kind: input.kind,
        title: input.title,
        body: input.body,
        payload: input.payload ?? {},
      },
      { durable: true, traceId: input.traceId },
    );

    return { notificationId: id, envelope };
  }

  /** Мгновенно отключает все WebSocket-вкладки отозванной сессии на ВСЕХ инстансах (через Redis adapter). */
  async disconnectSession(sid: string, reason: string): Promise<void> {
    if (!this.io) return;
    for (const ns of ALL_NAMESPACES) {
      const nsp = this.io.of(`/${ns}`);
      nsp.to(`session:${sid}`).emit("session.revoked", { reason });
      nsp.in(`session:${sid}`).disconnectSockets(true);
    }
  }

  /** Снимок состояния для пересинхронизации: СНАЧАЛА читаем seq, ПОТОМ данные БД (исключает дыру). */
  async getSnapshot(userId: string, ns: RealtimeNamespace): Promise<RealtimeSnapshotResponse> {
    const seq = await readCurrentSeq(this.deps.redis, ns, userId);
    const [notificationsUnread, driverProfile] = await Promise.all([
      countUnreadNotifications(this.deps.sql, userId, ns),
      ns === "driver" ? this.drivers.getProfileSummary(userId) : Promise.resolve(null),
    ]);

    return {
      stream: streamName(ns, userId),
      seq,
      serverTime: this.deps.clock.now().toISOString(),
      notificationsUnread,
      driverProfile,
    };
  }

  async markRead(userId: string, notificationId: string): Promise<boolean> {
    const res = await markNotificationRead(this.deps.sql, {
      id: notificationId,
      userId,
      now: this.deps.clock.now(),
    });
    if (!res) return false;
    const unreadCount = await countUnreadNotifications(this.deps.sql, userId, res.ns);
    this.io?.of(`/${res.ns}`).to(`user:${userId}`).emit("notifications.read_sync", { unreadCount });
    return true;
  }

  async markAllRead(userId: string, ns: RealtimeNamespace): Promise<number> {
    const updated = await markAllNotificationsRead(this.deps.sql, {
      userId,
      ns,
      now: this.deps.clock.now(),
    });
    this.io?.of(`/${ns}`).to(`user:${userId}`).emit("notifications.read_sync", { unreadCount: 0 });
    return updated;
  }

  async sendAdminNotice(authorId: string, body: AdminNoticeBody): Promise<AdminNoticeResponse> {
    const id = newId();
    const now = this.deps.clock.now();

    const targets: Array<{ ns: RealtimeNamespace; userIds: string[] }> = [];
    if (body.audience === "drivers" || body.audience === "all") {
      targets.push({ ns: "driver", userIds: await listActiveUserIdsByRole(this.deps.sql, "driver") });
    }
    if (body.audience === "passengers" || body.audience === "all") {
      targets.push({ ns: "passenger", userIds: await listActiveUserIdsByRole(this.deps.sql, "passenger") });
    }

    const uniqueRecipients = new Set<string>();
    for (const group of targets) {
      for (const uid of group.userIds) uniqueRecipients.add(uid);
    }

    await insertBroadcast(this.deps.sql, {
      id,
      authorId,
      audience: body.audience,
      level: body.level,
      text: body.text,
      recipientsCount: uniqueRecipients.size,
      now,
    });

    for (const group of targets) {
      for (const uid of group.userIds) {
        await this.publishToUser(
          group.ns,
          uid,
          "system.notice",
          { broadcastId: id, level: body.level, text: body.text },
          { durable: true },
        );
      }
    }

    return {
      id,
      audience: body.audience,
      level: body.level,
      text: body.text,
      recipientsCount: uniqueRecipients.size,
      createdAt: now.toISOString(),
    };
  }

  async getAdminStats(): Promise<AdminRealtimeStatsResponse> {
    let localSockets = 0;
    if (this.io) {
      for (const ns of ALL_NAMESPACES) {
        localSockets += this.io.of(`/${ns}`).sockets.size;
      }
    }
    return getAdminRealtimeStats(this.deps.redis, this.deps.config.instanceId, localSockets);
  }

  async trimStreamForDev(ns: RealtimeNamespace, userId: string, maxLen: number): Promise<void> {
    await trimUserStream(this.deps.redis, ns, userId, maxLen);
  }

  /** Корректная остановка инстанса: раздаём system.shutdown со случайным jitter (0–3000 мс) против thundering herd. */
  async gracefulShutdown(): Promise<void> {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }

    if (this.io) {
      for (const ns of ALL_NAMESPACES) {
        const nsp = this.io.of(`/${ns}`);
        for (const [, socket] of nsp.sockets) {
          const reconnectInMs = Math.floor(Math.random() * 3_000);
          socket.emit("system.shutdown", { reconnectInMs });
        }
      }
      // Короткая пауза, чтобы фреймы system.shutdown успели уйти в TCP-буфер до закрытия сокетов
      await new Promise((r) => setTimeout(r, 80));
      const serverToClose = this.io;
      this.io = null;
      await Promise.race([
        new Promise<void>((resolve) => {
          serverToClose.close(() => resolve());
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
      ]);
    }

    this.pubClient?.disconnect();
    this.subClient?.disconnect();
    this.pubClient = null;
    this.subClient = null;
  }
}
