import { z } from "zod";
import { DriverProfileStatus } from "./identity";

export const RealtimeNamespace = z.enum(["passenger", "driver", "admin"]);
export type RealtimeNamespace = z.infer<typeof RealtimeNamespace>;

/** Стандартный конверт важного (нумерованного) события, дублируемого в Redis Streams. */
export const RealtimeEnvelope = z.object({
  v: z.literal(1),
  type: z.string().min(1),
  id: z.uuid(),
  stream: z.string().min(1),
  seq: z.number().int().positive(),
  ts: z.iso.datetime(),
  traceId: z.string().min(1),
  data: z.record(z.string(), z.unknown()),
});
export type RealtimeEnvelope = z.infer<typeof RealtimeEnvelope>;

// --- Эфемерные события S → C ---

export const SystemHelloPayload = z.object({
  instanceId: z.string().min(1),
  serverTime: z.iso.datetime(),
  sessionId: z.uuid(),
  resumed: z.boolean(),
  streamSeq: z.number().int().nonnegative(),
});
export type SystemHelloPayload = z.infer<typeof SystemHelloPayload>;

export const SystemResyncRequiredPayload = z.object({
  stream: z.string().min(1),
  reason: z.enum(["gap", "expired"]),
});
export type SystemResyncRequiredPayload = z.infer<typeof SystemResyncRequiredPayload>;

export const SystemShutdownPayload = z.object({
  reconnectInMs: z.number().int().nonnegative(),
});
export type SystemShutdownPayload = z.infer<typeof SystemShutdownPayload>;

export const SessionRevokedPayload = z.object({
  reason: z.string().min(1),
});
export type SessionRevokedPayload = z.infer<typeof SessionRevokedPayload>;

export const AuthRefreshRequiredPayload = z.object({
  expiresAt: z.iso.datetime(),
});
export type AuthRefreshRequiredPayload = z.infer<typeof AuthRefreshRequiredPayload>;

export const PresenceChangedPayload = z.object({
  userId: z.uuid(),
  ns: RealtimeNamespace,
  online: z.boolean(),
  connections: z.number().int().nonnegative(),
});
export type PresenceChangedPayload = z.infer<typeof PresenceChangedPayload>;

// --- Важные события (data внутри RealtimeEnvelope) ---

export const SystemNoticeLevel = z.enum(["info", "warning"]);
export type SystemNoticeLevel = z.infer<typeof SystemNoticeLevel>;

export const SystemNoticeData = z.object({
  broadcastId: z.uuid().optional(),
  level: SystemNoticeLevel,
  text: z.string().min(1).max(1000),
});
export type SystemNoticeData = z.infer<typeof SystemNoticeData>;

export const NotificationCreatedData = z.object({
  notificationId: z.uuid(),
  kind: z.string().min(1),
  title: z.string().min(1),
  body: z.string(),
  payload: z.record(z.string(), z.unknown()).optional(),
});
export type NotificationCreatedData = z.infer<typeof NotificationCreatedData>;

export const NotificationsReadSyncData = z.object({
  unreadCount: z.number().int().nonnegative(),
});
export type NotificationsReadSyncData = z.infer<typeof NotificationsReadSyncData>;

// --- Команды клиента C → S (с commandId и ack) ---

export const CommandBase = z.object({
  commandId: z.uuid(),
});

export const TimeSyncCommand = CommandBase.extend({
  clientSentAt: z.number().optional(),
});
export type TimeSyncCommand = z.infer<typeof TimeSyncCommand>;

export const AuthRefreshCommand = CommandBase.extend({
  token: z.string().min(1),
});
export type AuthRefreshCommand = z.infer<typeof AuthRefreshCommand>;

export const DevEchoCommand = CommandBase.extend({
  text: z.string().min(1).max(1000),
});
export type DevEchoCommand = z.infer<typeof DevEchoCommand>;

export const AckSuccess = z.object({
  ok: z.literal(true),
  result: z.record(z.string(), z.unknown()),
});
export const AckError = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
  }),
});
export const AckResponse = z.discriminatedUnion("ok", [AckSuccess, AckError]);
export type AckResponse = z.infer<typeof AckResponse>;

// --- REST: снимок, уведомления, админка, dev ---

export const RealtimeSnapshotQuery = z.object({
  ns: RealtimeNamespace,
});

export const RealtimeSnapshotResponse = z.object({
  stream: z.string().min(1),
  seq: z.number().int().nonnegative(),
  serverTime: z.iso.datetime(),
  notificationsUnread: z.number().int().nonnegative(),
  driverProfile: z
    .object({
      status: DriverProfileStatus,
      version: z.number().int().positive(),
    })
    .nullable(),
});
export type RealtimeSnapshotResponse = z.infer<typeof RealtimeSnapshotResponse>;

export const NotificationItem = z.object({
  id: z.uuid(),
  ns: RealtimeNamespace,
  kind: z.string().min(1),
  title: z.string().min(1),
  body: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
  readAt: z.iso.datetime().nullable(),
});
export type NotificationItem = z.infer<typeof NotificationItem>;

export const NotificationsListQuery = z.object({
  ns: RealtimeNamespace,
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const NotificationsListResponse = z.object({
  items: z.array(NotificationItem),
  unreadCount: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
export type NotificationsListResponse = z.infer<typeof NotificationsListResponse>;

export const NotificationIdParams = z.object({ id: z.uuid() });

export const NotificationsReadAllBody = z.object({
  ns: RealtimeNamespace,
});

export const BroadcastAudience = z.enum(["all", "drivers", "passengers"]);
export type BroadcastAudience = z.infer<typeof BroadcastAudience>;

export const AdminNoticeBody = z.object({
  audience: BroadcastAudience,
  level: SystemNoticeLevel.default("info"),
  text: z.string().trim().min(1, "Введите текст рассылки").max(500),
});
export type AdminNoticeBody = z.infer<typeof AdminNoticeBody>;

export const AdminNoticeResponse = z.object({
  id: z.uuid(),
  audience: BroadcastAudience,
  level: SystemNoticeLevel,
  text: z.string(),
  recipientsCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
});
export type AdminNoticeResponse = z.infer<typeof AdminNoticeResponse>;

export const AdminRealtimeOnlineUser = z.object({
  userId: z.uuid(),
  ns: RealtimeNamespace,
  connections: z.number().int().nonnegative(),
  lastSeenAt: z.iso.datetime(),
});
export type AdminRealtimeOnlineUser = z.infer<typeof AdminRealtimeOnlineUser>;

export const AdminRealtimeStatsResponse = z.object({
  instances: z.array(
    z.object({
      id: z.string().min(1),
      sockets: z.number().int().nonnegative(),
      alive: z.boolean(),
    }),
  ),
  online: z.object({
    passenger: z.number().int().nonnegative(),
    driver: z.number().int().nonnegative(),
    admin: z.number().int().nonnegative(),
  }),
  onlineUsers: z.array(AdminRealtimeOnlineUser),
});
export type AdminRealtimeStatsResponse = z.infer<typeof AdminRealtimeStatsResponse>;

export const DevRealtimeEmitBody = z.object({
  ns: RealtimeNamespace,
  userId: z.uuid(),
  type: z.string().min(1).default("system.notice"),
  data: z.record(z.string(), z.unknown()).default({ level: "info", text: "Тестовое событие из Dev-панели" }),
  durable: z.boolean().default(true),
  duplicate: z.boolean().default(false),
});
export type DevRealtimeEmitBody = z.infer<typeof DevRealtimeEmitBody>;

export const DevRealtimeEmitResponse = z.object({
  delivered: z.boolean(),
  envelope: RealtimeEnvelope.nullable(),
  duplicated: z.boolean(),
});
export type DevRealtimeEmitResponse = z.infer<typeof DevRealtimeEmitResponse>;

export const DevRealtimeTrimBody = z.object({
  ns: RealtimeNamespace,
  userId: z.uuid(),
  maxLen: z.number().int().min(0).max(50).default(0),
});
export type DevRealtimeTrimBody = z.infer<typeof DevRealtimeTrimBody>;

export const DevAckDelayBody = z.object({
  delayMs: z.number().int().min(0).max(15_000),
});
export type DevAckDelayBody = z.infer<typeof DevAckDelayBody>;
