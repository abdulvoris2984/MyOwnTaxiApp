import type { AdminRealtimeOnlineUser, AdminRealtimeStatsResponse, RealtimeNamespace } from "@taxi/contracts";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Clock } from "../../platform/clock";

const PRESENCE_TTL_S = 24 * 3600;
const SWEEPER_LOCK_KEY = "lock:sweeper:presence";
const SWEEPER_LOCK_TTL_MS = 5_000;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export function presenceKey(ns: RealtimeNamespace, userId: string): string {
  return `rt:presence:${ns}:${userId}`;
}

export function instanceSocketsKey(instanceId: string): string {
  return `rt:instance-sockets:${instanceId}`;
}

export function onlineZsetKey(ns: RealtimeNamespace): string {
  return `rt:online:${ns}`;
}

export const GRACE_DEADLINES_KEY = "rt:grace:deadlines";

export async function markSocketConnected(
  redis: Redis,
  input: { ns: RealtimeNamespace; userId: string; socketId: string; instanceId: string; nowMs: number },
): Promise<{ connections: number; becameOnline: boolean }> {
  const pKey = presenceKey(input.ns, input.userId);
  const iKey = instanceSocketsKey(input.instanceId);
  const oKey = onlineZsetKey(input.ns);
  const member = `${input.ns}:${input.userId}`;
  const socketRef = `${input.ns}:${input.userId}:${input.socketId}`;

  const hadOnline = (await redis.zscore(oKey, input.userId)) !== null;

  const multi = redis.multi();
  multi.hset(pKey, input.socketId, `${input.instanceId}|${input.nowMs}`);
  multi.expire(pKey, PRESENCE_TTL_S);
  multi.sadd(iKey, socketRef);
  multi.expire(iKey, PRESENCE_TTL_S);
  multi.zrem(GRACE_DEADLINES_KEY, member);
  multi.zadd(oKey, input.nowMs, input.userId);
  multi.hlen(pKey);
  const res = await multi.exec();
  const connections = Number(res?.[6]?.[1] ?? 1);

  return { connections, becameOnline: !hadOnline };
}

export async function markSocketDisconnected(
  redis: Redis,
  input: {
    ns: RealtimeNamespace;
    userId: string;
    socketId: string;
    instanceId: string;
    nowMs: number;
    graceMs: number;
  },
): Promise<{ connections: number; graceScheduled: boolean }> {
  const pKey = presenceKey(input.ns, input.userId);
  const iKey = instanceSocketsKey(input.instanceId);
  const member = `${input.ns}:${input.userId}`;
  const socketRef = `${input.ns}:${input.userId}:${input.socketId}`;

  const multi = redis.multi();
  multi.hdel(pKey, input.socketId);
  multi.srem(iKey, socketRef);
  multi.hlen(pKey);
  const res = await multi.exec();
  const connections = Number(res?.[2]?.[1] ?? 0);

  if (connections === 0) {
    await redis.zadd(GRACE_DEADLINES_KEY, input.nowMs + input.graceMs, member);
    return { connections: 0, graceScheduled: true };
  }
  return { connections, graceScheduled: false };
}

/**
 * Уборщик присутствия (работает на одном инстансе под арендой лидерства `lock:sweeper:presence`):
 * 1) Чистит «осиротевшие» сокеты инстансов, чей heartbeat `ops:instance:{id}` истёк (после kill -9).
 * 2) Закрывает просроченные grace-таймеры из ZSET `rt:grace:deadlines` и уведомляет админку.
 */
export async function runPresenceSweep(deps: {
  redis: Redis;
  clock: Clock;
  instanceId: string;
  graceMs: number;
  log: Logger;
  onUserOffline: (ns: RealtimeNamespace, userId: string) => void;
}): Promise<{ cleanedInstances: number; markedOffline: number }> {
  const token = `${deps.instanceId}:${deps.clock.now().getTime()}`;
  const acquired = await deps.redis.set(SWEEPER_LOCK_KEY, token, "PX", SWEEPER_LOCK_TTL_MS, "NX");
  if (acquired !== "OK") return { cleanedInstances: 0, markedOffline: 0 };

  let cleanedInstances = 0;
  let markedOffline = 0;

  try {
    const nowMs = deps.clock.now().getTime();

    // 1. Проверяем инстансы, чьи ключи rt:instance-sockets:* ещё есть, а heartbeat ops:instance:* уже пропал
    const instKeys = await deps.redis.keys("rt:instance-sockets:*");
    for (const key of instKeys) {
      const instId = key.slice("rt:instance-sockets:".length);
      if (!instId || instId === deps.instanceId) continue;
      const alive = await deps.redis.exists(`ops:instance:${instId}`);
      if (alive) continue;

      const refs = await deps.redis.smembers(key);
      for (const ref of refs) {
        const [nsRaw, userId, socketId] = ref.split(":");
        if (!nsRaw || !userId || !socketId) continue;
        const ns = nsRaw as RealtimeNamespace;
        const pKey = presenceKey(ns, userId);
        await deps.redis.hdel(pKey, socketId);
        const remaining = await deps.redis.hlen(pKey);
        if (remaining === 0) {
          await deps.redis.zadd(GRACE_DEADLINES_KEY, nowMs + Math.min(deps.graceMs, 5_000), `${ns}:${userId}`);
        }
      }
      await deps.redis.del(key);
      cleanedInstances += 1;
      deps.log.info(
        { deadInstanceId: instId, removedSockets: refs.length },
        "presence: очищены сокеты упавшего инстанса",
      );
    }

    // 2. Разбираем просроченные grace-таймеры
    const expired = await deps.redis.zrangebyscore(GRACE_DEADLINES_KEY, "-inf", nowMs);
    for (const member of expired) {
      const sep = member.indexOf(":");
      if (sep <= 0) {
        await deps.redis.zrem(GRACE_DEADLINES_KEY, member);
        continue;
      }
      const ns = member.slice(0, sep) as RealtimeNamespace;
      const userId = member.slice(sep + 1);
      const remaining = await deps.redis.hlen(presenceKey(ns, userId));
      await deps.redis.zrem(GRACE_DEADLINES_KEY, member);
      if (remaining === 0) {
        await deps.redis.zrem(onlineZsetKey(ns), userId);
        markedOffline += 1;
        deps.onUserOffline(ns, userId);
      }
    }
  } finally {
    await deps.redis.eval(RELEASE_LOCK_LUA, 1, SWEEPER_LOCK_KEY, token).catch(() => undefined);
  }

  return { cleanedInstances, markedOffline };
}

export async function getAdminRealtimeStats(
  redis: Redis,
  localInstanceId: string,
  localSocketsCount: number,
): Promise<AdminRealtimeStatsResponse> {
  const [opsKeys, sockKeys] = await Promise.all([redis.keys("ops:instance:*"), redis.keys("rt:instance-sockets:*")]);

  const instIds = new Set<string>([localInstanceId]);
  const aliveSet = new Set<string>([localInstanceId]);
  for (const k of opsKeys) {
    const id = k.slice("ops:instance:".length);
    if (id) {
      instIds.add(id);
      aliveSet.add(id);
    }
  }
  for (const k of sockKeys) {
    const id = k.slice("rt:instance-sockets:".length);
    if (id) instIds.add(id);
  }

  const instances = await Promise.all(
    [...instIds].sort().map(async (id) => {
      const sockets = id === localInstanceId ? localSocketsCount : await redis.scard(instanceSocketsKey(id));
      return { id, sockets, alive: aliveSet.has(id) };
    }),
  );

  const namespaces: RealtimeNamespace[] = ["passenger", "driver", "admin"];
  const onlineCounts = { passenger: 0, driver: 0, admin: 0 };
  const onlineUsers: AdminRealtimeOnlineUser[] = [];

  for (const ns of namespaces) {
    const entries = await redis.zrange(onlineZsetKey(ns), 0, -1, "WITHSCORES");
    onlineCounts[ns] = entries.length / 2;
    for (let i = 0; i < entries.length; i += 2) {
      const userId = entries[i];
      if (!userId) continue;
      const scoreMs = Number(entries[i + 1] ?? Date.now());
      const connections = await redis.hlen(presenceKey(ns, userId));
      onlineUsers.push({
        userId,
        ns,
        connections,
        lastSeenAt: new Date(scoreMs).toISOString(),
      });
    }
  }

  return { instances, online: onlineCounts, onlineUsers };
}
