import type { Redis } from "ioredis";
import { cellR9Key, driverStateKey, geoAvailKey, geoOnlineKey, lastSeenKey } from "../tracking";

export const dispatchOrderLockKey = (orderId: string) => `lock:dispatch:order:${orderId}`;
export const dispatchFenceKey = (orderId: string) => `fence:dispatch:${orderId}`;
export const driverOfferCooldownKey = (driverId: string) => `drv:offer-cooldown:${driverId}`;
export const dispatchMetricsBucketKey = (bucket: string) => `dispatch:metrics:${bucket}`;

/**
 * Атомарный захват водителя под оффер (Lua CAS `online → offered`).
 * Если два заказа одновременно выбрали одного водителя, скрипт выполнится
 * последовательно в одном потоке Redis — ровно один диспетчер получит `OK`,
 * второй получит `MISMATCH` и перейдёт к следующему кандидату (гонка №1).
 *
 * KEYS:
 *   1 = drv:state:{driverId}
 *   2 = drv:geo:{area}:avail:{class}
 * ARGV:
 *   1 = driverId
 *   2 = offerId
 *   3 = orderId
 */
const CLAIM_DRIVER_LUA = `
local stateKey = KEYS[1]
local geoAvail = KEYS[2]

local driverId = ARGV[1]
local offerId = ARGV[2]
local orderId = ARGV[3]

local vals = redis.call("HMGET", stateKey, "status", "cellR9")
local status = vals[1]
local cell = vals[2] or ""

if not status then
  return {"MISSING", ""}
end

if status ~= "online" then
  return {"MISMATCH", status}
end

redis.call("ZREM", geoAvail, driverId)
if cell ~= "" then
  redis.call("SREM", "drv:cell:r9:" .. cell, driverId)
end

redis.call("HSET", stateKey,
  "status", "offered",
  "offerId", offerId,
  "orderId", orderId
)

return {"OK", status}
`;

/**
 * Атомарное освобождение/перевод водителя из `offered` в `online` или `assigned`.
 * Проверяет `offerId` (если задан), чтобы запоздалый таймаут старого оффера
 * не мог освободить водителя, уже получившего новый оффер.
 *
 * KEYS:
 *   1 = drv:state:{driverId}
 *   2 = drv:geo:{area}:online
 *   3 = drv:geo:{area}:avail:{class}
 *   4 = drv:last_seen:{area}
 * ARGV:
 *   1 = driverId
 *   2 = expectedOfferId ("" = любой)
 *   3 = nextStatus ("online" | "assigned")
 *   4 = orderId ("" если online)
 *   5 = nowMs
 */
const RELEASE_DRIVER_LUA = `
local stateKey = KEYS[1]
local geoOnline = KEYS[2]
local geoAvail = KEYS[3]
local lastSeen = KEYS[4]

local driverId = ARGV[1]
local expectedOfferId = ARGV[2]
local nextStatus = ARGV[3]
local orderId = ARGV[4]
local nowMs = ARGV[5]

local vals = redis.call("HMGET", stateKey, "status", "offerId", "lat", "lon", "cellR9")
local status = vals[1]
local currOfferId = vals[2] or ""
local lat = tonumber(vals[3] or "0")
local lon = tonumber(vals[4] or "0")
local cell = vals[5] or ""

if not status then
  return {"MISSING", ""}
end

if expectedOfferId ~= "" and currOfferId ~= "" and currOfferId ~= expectedOfferId then
  return {"OFFER_MISMATCH", currOfferId}
end

if status ~= "offered" and not (nextStatus == "assigned" and status == "online") then
  return {"STATUS_MISMATCH", status}
end

redis.call("HDEL", stateKey, "offerId")

if nextStatus == "online" then
  redis.call("HDEL", stateKey, "orderId")
  redis.call("HSET", stateKey, "status", "online")
  if lat ~= 0 or lon ~= 0 then
    redis.call("GEOADD", geoOnline, lon, lat, driverId)
    redis.call("GEOADD", geoAvail, lon, lat, driverId)
  end
  if cell ~= "" then
    redis.call("SADD", "drv:cell:r9:" .. cell, driverId)
  end
  redis.call("ZADD", lastSeen, tonumber(nowMs), driverId)
else
  redis.call("ZREM", geoAvail, driverId)
  if cell ~= "" then
    redis.call("SREM", "drv:cell:r9:" .. cell, driverId)
  end
  redis.call("HSET", stateKey, "status", nextStatus, "orderId", orderId)
end

return {"OK", status}
`;

/** Безопасное освобождение распределённой блокировки: удаляем ТОЛЬКО свой токен (compare-and-delete). */
const COMPARE_AND_DELETE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export async function claimDriverForOfferLua(
  redis: Redis,
  input: { driverId: string; area: string; vehicleClass: string; offerId: string; orderId: string },
): Promise<{ ok: boolean; reason?: string; currentStatus?: string }> {
  const res = (await redis.eval(
    CLAIM_DRIVER_LUA,
    2,
    driverStateKey(input.driverId),
    geoAvailKey(input.area, input.vehicleClass),
    input.driverId,
    input.offerId,
    input.orderId,
  )) as [string, string];

  if (res[0] === "OK") return { ok: true, currentStatus: res[1] };
  return { ok: false, reason: res[0], currentStatus: res[1] };
}

export async function releaseDriverFromOfferLua(
  redis: Redis,
  input: {
    driverId: string;
    area: string;
    vehicleClass: string;
    expectedOfferId: string | null;
    nextStatus: "online" | "assigned";
    orderId?: string | null;
    nowMs: number;
  },
): Promise<{ ok: boolean; reason?: string; detail?: string }> {
  const res = (await redis.eval(
    RELEASE_DRIVER_LUA,
    4,
    driverStateKey(input.driverId),
    geoOnlineKey(input.area),
    geoAvailKey(input.area, input.vehicleClass),
    lastSeenKey(input.area),
    input.driverId,
    input.expectedOfferId ?? "",
    input.nextStatus,
    input.orderId ?? "",
    String(input.nowMs),
  )) as [string, string];

  if (res[0] === "OK") return { ok: true, detail: res[1] };
  return { ok: false, reason: res[0], detail: res[1] };
}

export async function acquireOrderDispatchLock(
  redis: Redis,
  orderId: string,
  token: string,
  ttlMs: number,
): Promise<{ acquired: boolean; fence: number }> {
  const ok = await redis.set(dispatchOrderLockKey(orderId), token, "PX", ttlMs, "NX");
  if (ok !== "OK") return { acquired: false, fence: 0 };
  const fence = await redis.incr(dispatchFenceKey(orderId));
  await redis.expire(dispatchFenceKey(orderId), 86_400);
  return { acquired: true, fence };
}

export async function releaseOrderDispatchLock(redis: Redis, orderId: string, token: string): Promise<boolean> {
  const deleted = (await redis.eval(COMPARE_AND_DELETE_LUA, 1, dispatchOrderLockKey(orderId), token)) as number;
  return deleted === 1;
}

export { cellR9Key };
