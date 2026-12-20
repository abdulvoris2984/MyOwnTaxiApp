import type { LocationSource } from "@taxi/contracts";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Clock } from "../../platform/clock";
import type { Sql } from "../../platform/db";
import { withLease } from "../../platform/jobs/lease";

export type BufferedLocationPoint = {
  driverId: string;
  recordedAt: Date;
  receivedAt: Date;
  shiftId: string;
  orderId: string | null;
  rawLat: number;
  rawLon: number;
  filteredLat: number | null;
  filteredLon: number | null;
  accuracyM: number;
  speedMps: number | null;
  headingDeg: number | null;
  source: LocationSource;
  flags: number;
  deviceSeq: number;
};

/**
 * Пакетный буфер записи истории координат в партиционированную таблицу `tracking.location_points`:
 * сбрасывает пачку каждые 2 с или по достижении 500 строк, а также при корректной остановке сервера.
 * Потеря до 2 с истории при жёстком kill -9 — осознанный компромисс ради разгрузки WAL (ADR 0036).
 */
export class LocationHistoryWriter {
  private buffer: BufferedLocationPoint[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  private lastFlushMs = 0;

  constructor(
    private readonly sql: Sql,
    private readonly log: Logger,
    private readonly opts: { flushIntervalMs?: number; maxBatchSize?: number } = {},
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.opts.flushIntervalMs ?? 2_000);
    this.timer.unref?.();
  }

  enqueue(point: BufferedLocationPoint): void {
    this.buffer.push(point);
    if (this.buffer.length >= (this.opts.maxBatchSize ?? 500)) {
      void this.flush();
    }
  }

  get bufferSize(): number {
    return this.buffer.length;
  }

  get lastFlushDurationMs(): number {
    return this.lastFlushMs;
  }

  async flush(): Promise<number> {
    if (this.flushing || this.buffer.length === 0) return 0;
    this.flushing = true;
    const batch = this.buffer.splice(0, 1_000);
    const started = performance.now();

    try {
      await this.sql.begin(async (tx) => {
        const q = tx as unknown as Sql;
        for (const p of batch) {
          await q`
            insert into tracking.location_points (
              driver_id, recorded_at, received_at, shift_id, order_id,
              location, filtered_location, accuracy_m, speed_mps, heading_deg,
              source, flags, device_seq
            )
            values (
              ${p.driverId}::uuid,
              ${p.recordedAt},
              ${p.receivedAt},
              ${p.shiftId}::uuid,
              ${p.orderId ? q`${p.orderId}::uuid` : q`null`},
              ST_SetSRID(ST_MakePoint(${p.rawLon}, ${p.rawLat}), 4326)::geography,
              ${
                p.filteredLat !== null && p.filteredLon !== null
                  ? q`ST_SetSRID(ST_MakePoint(${p.filteredLon}, ${p.filteredLat}), 4326)::geography`
                  : q`null`
              },
              ${p.accuracyM},
              ${p.speedMps},
              ${p.headingDeg},
              ${p.source},
              ${p.flags},
              ${p.deviceSeq}
            )
            on conflict (driver_id, recorded_at, device_seq) do nothing
          `;
        }
      });
      this.lastFlushMs = Math.round((performance.now() - started) * 10) / 10;
      return batch.length;
    } catch (err) {
      this.log.warn({ err, batchSize: batch.length }, "ошибка сброса буфера истории координат");
      return 0;
    } finally {
      this.flushing = false;
    }
  }

  async stopAndFlush(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.buffer.length > 0) {
      const wrote = await this.flush();
      if (wrote === 0) break;
    }
  }
}

function formatYmdUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

/**
 * Ежедневное обслуживание суточных партиций `tracking.location_points` под арендой лидерства `lock:job:partitions`:
 * - создаёт партиции на 3 дня вперёд;
 * - мгновенно удаляет партиции старше `retentionDays` (по умолчанию 14 дней) через DETACH + DROP PARTITION.
 */
export async function maintainLocationPartitions(deps: {
  sql: Sql;
  redis: Redis;
  clock: Clock;
  log: Logger;
  retentionDays?: number;
}): Promise<{ created: string[]; dropped: string[] }> {
  const lease = await withLease(deps.redis, "partitions", 60_000, async () => {
    const now = deps.clock.now();
    const retentionDays = deps.retentionDays ?? 14;
    const created: string[] = [];
    const dropped: string[] = [];

    for (let offset = -1; offset <= 3; offset++) {
      const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
      const dayEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset + 1));
      const partName = `location_points_${formatYmdUtc(dayStart)}`;

      const existing = await deps.sql<{ exists: boolean }[]>`
        select to_regclass(${`tracking.${partName}`}) is not null as exists
      `;
      if (!existing[0]?.exists) {
        await deps.sql.unsafe(
          `CREATE TABLE IF NOT EXISTS tracking.${partName} PARTITION OF tracking.location_points FOR VALUES FROM ('${dayStart.toISOString()}') TO ('${dayEnd.toISOString()}')`,
        );
        created.push(partName);
      }
    }

    const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - retentionDays));
    const cutoffYmd = formatYmdUtc(cutoff);

    const parts = await deps.sql<{ relname: string }[]>`
      select c.relname
      from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      join pg_namespace n on n.oid = p.relnamespace
      where n.nspname = 'tracking' and p.relname = 'location_points'
    `;

    for (const row of parts) {
      const m = /^location_points_(\d{8})$/.exec(row.relname);
      if (m?.[1] && m[1] < cutoffYmd) {
        await deps.sql.unsafe(`ALTER TABLE tracking.location_points DETACH PARTITION tracking.${row.relname}`);
        await deps.sql.unsafe(`DROP TABLE IF EXISTS tracking.${row.relname}`);
        dropped.push(row.relname);
      }
    }

    if (created.length > 0 || dropped.length > 0) {
      deps.log.info({ created, dropped }, "tracking: обслужены суточные партиции location_points");
    }
    return { created, dropped };
  });

  return lease.acquired ? lease.value : { created: [], dropped: [] };
}
