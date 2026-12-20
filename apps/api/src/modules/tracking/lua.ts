import type { DriverAvailabilityStatus } from "@taxi/contracts";
import type { Redis } from "ioredis";

export const driverStateKey = (driverId: string) => `drv:state:${driverId}`;
export const driverDeviceKey = (driverId: string) => `drv:device:${driverId}`;
export const geoOnlineKey = (area: string) => `drv:geo:${area}:online`;
export const geoAvailKey = (area: string, vehicleClass: string) => `drv:geo:${area}:avail:${vehicleClass}`;
export const cellR9Key = (h3Cell: string) => `drv:cell:r9:${h3Cell}`;
export const lastSeenKey = (area: string) => `drv:last_seen:${area}`;
export const etaNearbyCacheKey = (vehicleClass: string, h3r8: string) => `eta:nearby:${vehicleClass}:${h3r8}`;

const STATE_TTL_S = 86_400;

/**
 * Атомарное обновление «горячего» состояния водителя и ДВУХ пространственных индексов (Redis GEO + H3 r9).
 * Осознанное ограничение (ADR 0032): ключ старой ячейки `drv:cell:r9:{old}` вычисляется внутри Lua
 * из `drv:state:{id}` — корректно на одиночном Redis, но требует редизайна (hash-tag / двухфазно) в Redis Cluster.
 *
 * KEYS:
 *   1 = drv:state:{driverId}
 *   2 = drv:geo:{area}:online
 *   3 = drv:geo:{area}:avail:{class}
 *   4 = drv:last_seen:{area}
 *   5 = drv:cell:r9:{newCellR9}
 * ARGV:
 *   1 = driverId
 *   2 = lon
 *   3 = lat
 *   4 = accuracyM
 *   5 = speedMps
 *   6 = headingDeg
 *   7 = deviceTsMs
 *   8 = receivedAtMs
 *   9 = newCellR9
 *  10 = seq
 *  11 = stateTtlS
 *
 * Возвращает: [code, prevCell, newCell, status]
 *   code: "OK" | "NOT_ONLINE" | "OUT_OF_ORDER"
 */
const UPDATE_LOCATION_LUA = `
local stateKey = KEYS[1]
local geoOnline = KEYS[2]
local geoAvail = KEYS[3]
local lastSeen = KEYS[4]
local newCellKey = KEYS[5]

local driverId = ARGV[1]
local lon = tonumber(ARGV[2])
local lat = tonumber(ARGV[3])
local accuracyM = ARGV[4]
local speedMps = ARGV[5]
local headingDeg = ARGV[6]
local deviceTsMs = tonumber(ARGV[7])
local receivedAtMs = tonumber(ARGV[8])
local newCell = ARGV[9]
local seq = ARGV[10]
local ttlS = tonumber(ARGV[11])

local vals = redis.call("HMGET", stateKey, "status", "deviceTsMs", "cellR9")
local status = vals[1]
local prevDeviceTs = tonumber(vals[2] or "0")
local prevCell = vals[3] or ""

if not status or (status ~= "online" and status ~= "paused" and status ~= "stale" and status ~= "offered" and status ~= "assigned" and status ~= "on_trip") then
  return {"NOT_ONLINE", prevCell, newCell, status or "offline"}
end

if prevDeviceTs > 0 and deviceTsMs <= prevDeviceTs then
  return {"OUT_OF_ORDER", prevCell, newCell, status}
end

-- Если водитель был stale, свежая точка возвращает его обратно в online
local effectiveStatus = status
if status == "stale" then
  effectiveStatus = "online"
end

redis.call("GEOADD", geoOnline, lon, lat, driverId)
redis.call("ZADD", lastSeen, receivedAtMs, driverId)

if effectiveStatus == "online" then
  redis.call("GEOADD", geoAvail, lon, lat, driverId)
  if prevCell ~= "" and prevCell ~= newCell then
    local oldCellKey = "drv:cell:r9:" .. prevCell
    redis.call("SREM", oldCellKey, driverId)
  end
  redis.call("SADD", newCellKey, driverId)
else
  redis.call("ZREM", geoAvail, driverId)
  if prevCell ~= "" then
    redis.call("SREM", "drv:cell:r9:" .. prevCell, driverId)
  end
end

redis.call("HSET", stateKey,
  "status", effectiveStatus,
  "lat", tostring(lat),
  "lon", tostring(lon),
  "accuracyM", accuracyM,
  "speedMps", speedMps,
  "headingDeg", headingDeg,
  "deviceTsMs", tostring(deviceTsMs),
  "receivedAtMs", tostring(receivedAtMs),
  "cellR9", newCell,
  "lastSeq", seq
)
redis.call("EXPIRE", stateKey, ttlS)

return {"OK", prevCell, newCell, effectiveStatus}
`;

/**
 * Атомарный compare-and-set переход статуса водителя в Redis (против гонки «ушёл с линии» vs «уборщик stale»).
 * KEYS:
 *   1 = drv:state:{driverId}
 *   2 = drv:geo:{area}:online
 *   3 = drv:geo:{area}:avail:{class}
 *   4 = drv:last_seen:{area}
 *   5 = drv:device:{driverId}
 * ARGV:
 *   1 = driverId
 *   2 = expectedStatus ("" = любой)
 *   3 = nextStatus
 *   4 = receivedAtMs
 */
const TRANSITION_STATUS_LUA = `
local stateKey = KEYS[1]
local geoOnline = KEYS[2]
local geoAvail = KEYS[3]
local lastSeen = KEYS[4]
local deviceKey = KEYS[5]

local driverId = ARGV[1]
local expected = ARGV[2]
local nextStatus = ARGV[3]
local nowMs = ARGV[4]

local vals = redis.call("HMGET", stateKey, "status", "lat", "lon", "cellR9")
local curr = vals[1]
local lat = tonumber(vals[2] or "0")
local lon = tonumber(vals[3] or "0")
local cell = vals[4] or ""

if not curr then
  return {"MISSING", ""}
end

if expected ~= "" and curr ~= expected then
  return {"MISMATCH", curr}
end

if nextStatus == "offline" then
  redis.call("ZREM", geoOnline, driverId)
  redis.call("ZREM", geoAvail, driverId)
  redis.call("ZREM", lastSeen, driverId)
  if cell ~= "" then
    redis.call("SREM", "drv:cell:r9:" .. cell, driverId)
  end
  redis.call("DEL", stateKey, deviceKey)
  return {"OK", curr}
end

if nextStatus == "online" then
  if lat ~= 0 or lon ~= 0 then
    redis.call("GEOADD", geoOnline, lon, lat, driverId)
    redis.call("GEOADD", geoAvail, lon, lat, driverId)
  end
  if cell ~= "" then
    redis.call("SADD", "drv:cell:r9:" .. cell, driverId)
  end
  redis.call("ZADD", lastSeen, tonumber(nowMs), driverId)
else
  -- paused / stale / offered / assigned / on_trip — скрываем из индекса свободных
  redis.call("ZREM", geoAvail, driverId)
  if cell ~= "" then
    redis.call("SREM", "drv:cell:r9:" .. cell, driverId)
  end
end

redis.call("HSET", stateKey, "status", nextStatus)
return {"OK", curr}
`;

export type LuaUpdateResult = {
  code: "OK" | "NOT_ONLINE" | "OUT_OF_ORDER";
  prevCell: string;
  newCell: string;
  status: DriverAvailabilityStatus;
  latencyMs: number;
};

export async function runUpdateLocationLua(
  redis: Redis,
  input: {
    driverId: string;
    area: string;
    vehicleClass: string;
    lat: number;
    lon: number;
    accuracyM: number;
    speedMps: number;
    headingDeg: number;
    deviceTsMs: number;
    receivedAtMs: number;
    newCellR9: string;
    seq: number;
  },
): Promise<LuaUpdateResult> {
  const started = performance.now();
  const res = (await redis.eval(
    UPDATE_LOCATION_LUA,
    5,
    driverStateKey(input.driverId),
    geoOnlineKey(input.area),
    geoAvailKey(input.area, input.vehicleClass),
    lastSeenKey(input.area),
    cellR9Key(input.newCellR9),
    input.driverId,
    String(input.lon),
    String(input.lat),
    String(input.accuracyM),
    String(input.speedMps),
    String(input.headingDeg),
    String(input.deviceTsMs),
    String(input.receivedAtMs),
    input.newCellR9,
    String(input.seq),
    String(STATE_TTL_S),
  )) as [string, string, string, string];

  return {
    code: (res[0] as LuaUpdateResult["code"]) ?? "NOT_ONLINE",
    prevCell: res[1] ?? "",
    newCell: res[2] ?? input.newCellR9,
    status: (res[3] as DriverAvailabilityStatus) ?? "offline",
    latencyMs: Math.round((performance.now() - started) * 100) / 100,
  };
}

export async function runTransitionStatusLua(
  redis: Redis,
  input: {
    driverId: string;
    area: string;
    vehicleClass: string;
    expectedStatus: DriverAvailabilityStatus | null;
    nextStatus: DriverAvailabilityStatus;
    nowMs: number;
  },
): Promise<{ ok: boolean; prevStatus: string; reason?: string }> {
  const res = (await redis.eval(
    TRANSITION_STATUS_LUA,
    5,
    driverStateKey(input.driverId),
    geoOnlineKey(input.area),
    geoAvailKey(input.area, input.vehicleClass),
    lastSeenKey(input.area),
    driverDeviceKey(input.driverId),
    input.driverId,
    input.expectedStatus ?? "",
    input.nextStatus,
    String(input.nowMs),
  )) as [string, string];

  if (res[0] === "OK") {
    return { ok: true, prevStatus: res[1] ?? "" };
  }
  return { ok: false, prevStatus: res[1] ?? "", reason: res[0] };
}
