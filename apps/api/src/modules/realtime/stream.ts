import type { RealtimeEnvelope, RealtimeNamespace } from "@taxi/contracts";
import type { Redis } from "ioredis";
import { newId } from "../../platform/ids";

const SEQ_TTL_S = 7 * 24 * 3600; // 7 дней
const STREAM_TTL_S = 24 * 3600; // 1 день
const STREAM_MAXLEN = 200;

/**
 * Атомарная публикация важного события в Redis:
 * INCR счётчика последовательности → XADD с явным ID `<seq>-0` и обрезкой MAXLEN ~ 200 → EXPIRE обоих ключей.
 * Префикс и суффикс JSON склеиваются вокруг числа seq прямо в Lua, чтобы порядок seq и записей в Stream совпадал строго.
 */
const PUBLISH_DURABLE_LUA = `
local seq = redis.call("INCR", KEYS[1])
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
local env = ARGV[3] .. tostring(seq) .. ARGV[4]
redis.call("XADD", KEYS[2], "MAXLEN", "~", tonumber(ARGV[5]), tostring(seq) .. "-0", "env", env)
redis.call("EXPIRE", KEYS[2], tonumber(ARGV[2]))
return {seq, env}
`;

export function streamName(ns: RealtimeNamespace, userId: string): string {
  return `${ns}:${userId}`;
}

export function seqKey(ns: RealtimeNamespace, userId: string): string {
  return `rt:seq:${ns}:${userId}`;
}

export function streamKey(ns: RealtimeNamespace, userId: string): string {
  return `rt:stream:${ns}:${userId}`;
}

export async function appendDurableEvent(
  redis: Redis,
  input: {
    ns: RealtimeNamespace;
    userId: string;
    type: string;
    data: Record<string, unknown>;
    ts: Date;
    traceId?: string;
    id?: string;
  },
): Promise<RealtimeEnvelope> {
  const id = input.id ?? newId();
  const stream = streamName(input.ns, input.userId);
  const ts = input.ts.toISOString();
  const traceId = input.traceId ?? newId();

  // Собираем JSON с разрывом на месте числового поля seq, чтобы вставить атомарный INCR в Lua
  const prefix = `{"v":1,"type":${JSON.stringify(input.type)},"id":${JSON.stringify(id)},"stream":${JSON.stringify(stream)},"seq":`;
  const suffix = `,"ts":${JSON.stringify(ts)},"traceId":${JSON.stringify(traceId)},"data":${JSON.stringify(input.data)}}`;

  const result = (await redis.eval(
    PUBLISH_DURABLE_LUA,
    2,
    seqKey(input.ns, input.userId),
    streamKey(input.ns, input.userId),
    String(SEQ_TTL_S),
    String(STREAM_TTL_S),
    prefix,
    suffix,
    String(STREAM_MAXLEN),
  )) as [number, string];

  const seq = Number(result[0]);
  return {
    v: 1,
    type: input.type,
    id,
    stream,
    seq,
    ts,
    traceId,
    data: input.data,
  };
}

export async function readCurrentSeq(redis: Redis, ns: RealtimeNamespace, userId: string): Promise<number> {
  const raw = await redis.get(seqKey(ns, userId));
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export type ReplayOutcome =
  | { kind: "up_to_date"; currentSeq: number; events: RealtimeEnvelope[] }
  | { kind: "replay"; currentSeq: number; events: RealtimeEnvelope[] }
  | { kind: "resync"; reason: "gap" | "expired"; currentSeq: number };

/**
 * Досылка пропущенных событий после lastSeq из Redis Stream.
 * Если клиент отстал дальше самой старой записи потока (обрезан MAXLEN или истёк TTL) → resync.
 */
export async function readMissedEvents(
  redis: Redis,
  ns: RealtimeNamespace,
  userId: string,
  lastSeq: number,
): Promise<ReplayOutcome> {
  const currentSeq = await readCurrentSeq(redis, ns, userId);
  if (lastSeq >= currentSeq) {
    return { kind: "up_to_date", currentSeq, events: [] };
  }
  if (lastSeq < 0 || !Number.isInteger(lastSeq)) {
    return { kind: "resync", reason: "gap", currentSeq };
  }

  const key = streamKey(ns, userId);
  const oldest = (await redis.xrange(key, "-", "+", "COUNT", 1)) as Array<[string, string[]]>;
  if (oldest.length === 0) {
    return { kind: "resync", reason: "expired", currentSeq };
  }

  const oldestId = oldest[0]?.[0] ?? "";
  const oldestSeq = Number.parseInt(oldestId.split("-")[0] ?? "0", 10);
  if (oldestSeq > lastSeq + 1) {
    return { kind: "resync", reason: "gap", currentSeq };
  }

  // Исключающая нижняя граница `(<lastSeq>-0` — отдаём строго новее lastSeq по порядку
  const startBound = lastSeq === 0 ? "-" : `(${lastSeq}-0`;
  const rows = (await redis.xrange(key, startBound, "+")) as Array<[string, string[]]>;
  const events: RealtimeEnvelope[] = [];
  for (const [, fields] of rows) {
    for (let i = 0; i < fields.length; i += 2) {
      const val = fields[i + 1];
      if (fields[i] === "env" && val) {
        events.push(JSON.parse(val) as RealtimeEnvelope);
      }
    }
  }
  return { kind: "replay", currentSeq, events };
}

/** Dev-инструмент: обрезать поток пользователя, чтобы проверить ветку system.resync.required. */
export async function trimUserStream(
  redis: Redis,
  ns: RealtimeNamespace,
  userId: string,
  maxLen: number,
): Promise<void> {
  const key = streamKey(ns, userId);
  if (maxLen <= 0) {
    await redis.del(key);
  } else {
    await redis.xtrim(key, "MAXLEN", maxLen);
  }
}
