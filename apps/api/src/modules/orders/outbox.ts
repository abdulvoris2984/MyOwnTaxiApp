import type { DevOutboxStatsResponse, OutboxRowDto, RealtimeNamespace } from "@taxi/contracts";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Clock } from "../../platform/clock";
import type { Sql } from "../../platform/db";
import { newId } from "../../platform/ids";
import { withLease } from "../../platform/jobs/lease";
import type { RealtimeService } from "../realtime";

export type OutboxTargets = {
  users?: Array<{ ns: RealtimeNamespace; id: string }>;
  adminEvent?: string;
  queues?: string[];
};

export type OutboxQueueConsumer = (
  queue: string,
  event: {
    eventId: string;
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: Record<string, unknown>;
  },
) => void | Promise<void>;

/**
 * Запись события в `orders.outbox` строго ВНУТРИ той же SQL-транзакции, что меняет заказ (ADR 0040).
 * После вставки посылаем `pg_notify('outbox', '')` как подсказку ретранслятору проснуться без задержки.
 */
export async function insertOutboxEvent(
  tx: Sql,
  input: {
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: Record<string, unknown>;
    targets: OutboxTargets;
    now: Date;
  },
): Promise<string> {
  const eventId = newId();
  await tx`
    insert into orders.outbox (event_id, aggregate_type, aggregate_id, event_type, payload, targets, created_at)
    values (
      ${eventId}::uuid,
      ${input.aggregateType},
      ${input.aggregateId}::uuid,
      ${input.eventType},
      ${tx.json(input.payload as never)},
      ${tx.json(input.targets as never)},
      ${input.now}
    )
  `;
  await tx`select pg_notify('outbox', ${eventId})`;
  return eventId;
}

export async function listOutboxForAggregate(sql: Sql, aggregateId: string): Promise<OutboxRowDto[]> {
  const rows = await sql<
    Array<{
      id: string;
      eventId: string;
      aggregateType: string;
      aggregateId: string;
      eventType: string;
      createdAt: Date;
      publishedAt: Date | null;
      attempts: number;
      lastError: string | null;
    }>
  >`
    select
      id::text as id,
      event_id as "eventId",
      aggregate_type as "aggregateType",
      aggregate_id as "aggregateId",
      event_type as "eventType",
      created_at as "createdAt",
      published_at as "publishedAt",
      attempts,
      last_error as "lastError"
    from orders.outbox
    where aggregate_id = ${aggregateId}::uuid
    order by id asc
  `;

  return rows.map((r) => ({
    id: Number(r.id),
    eventId: r.eventId,
    aggregateType: r.aggregateType,
    aggregateId: r.aggregateId,
    eventType: r.eventType,
    createdAt: r.createdAt.toISOString(),
    publishedAt: r.publishedAt ? r.publishedAt.toISOString() : null,
    attempts: r.attempts,
    lastError: r.lastError,
  }));
}

type PendingOutboxRow = {
  id: string;
  eventId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  targets: OutboxTargets;
};

/**
 * Ретранслятор Transactional Outbox (polling 200 мс + SKIP LOCKED под арендой лидерства `lock:job:outbox-relay`):
 * гарантирует доставку at-least-once событий заказа в RealtimeService и в очереди (диспетчеризация Фазы 8)
 * в строгом порядке `id ASC` даже при падении процесса сразу после коммита транзакции.
 */
export class OutboxRelay {
  private timer: ReturnType<typeof setInterval> | null = null;
  private paused = false;
  private publishedTotal = 0;
  private queueConsumers: OutboxQueueConsumer[] = [];
  private activeBatch: Promise<number> | null = null;

  constructor(
    private readonly deps: { sql: Sql; redis: Redis; clock: Clock; log: Logger; instanceId: string },
    private readonly realtime: RealtimeService,
  ) {}

  onQueueEvent(consumer: OutboxQueueConsumer): void {
    this.queueConsumers.push(consumer);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 200);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    void this.tick();
  }

  isPaused(): boolean {
    return this.paused;
  }

  async tick(): Promise<number> {
    if (this.paused) return 0;
    const lease = await withLease(this.deps.redis, "outbox-relay", 5_000, async () => {
      return this.processBatch();
    });
    return lease.acquired ? lease.value : 0;
  }

  /** Немедленная прогонка пачки (для тестов и сразу после коммита). */
  async processBatch(limit = 50): Promise<number> {
    if (this.paused) return 0;
    if (this.activeBatch) {
      await this.activeBatch.catch(() => 0);
    }
    const run = this.runBatchOnce(limit);
    this.activeBatch = run;
    try {
      return await run;
    } finally {
      if (this.activeBatch === run) this.activeBatch = null;
    }
  }

  private async runBatchOnce(limit: number): Promise<number> {
    if (this.paused) return 0;
    const now = this.deps.clock.now();
    let published = 0;

    await this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;
      const rows = await q<PendingOutboxRow[]>`
        select
          id::text as id,
          event_id as "eventId",
          aggregate_type as "aggregateType",
          aggregate_id as "aggregateId",
          event_type as "eventType",
          payload,
          targets
        from orders.outbox
        where published_at is null
        order by id asc
        limit ${limit}
        for update skip locked
      `;

      for (const row of rows) {
        try {
          const targets = row.targets ?? {};
          for (const u of targets.users ?? []) {
            await this.realtime.publishToUser(u.ns, u.id, row.eventType, row.payload, {
              durable: true,
              traceId: row.eventId,
            });
          }
          if (targets.adminEvent) {
            this.realtime.publishToRoom("admin", "admin:live", targets.adminEvent, row.payload);
          }
          for (const qName of targets.queues ?? []) {
            for (const consumer of this.queueConsumers) {
              await consumer(qName, {
                eventId: row.eventId,
                aggregateType: row.aggregateType,
                aggregateId: row.aggregateId,
                eventType: row.eventType,
                payload: row.payload,
              });
            }
          }

          await q`
            update orders.outbox
            set published_at = ${now}, attempts = attempts + 1, last_error = null
            where id = ${row.id}::bigint
          `;
          published += 1;
          this.publishedTotal += 1;
        } catch (err) {
          await q`
            update orders.outbox
            set attempts = attempts + 1, last_error = ${(err as Error).message.slice(0, 500)}
            where id = ${row.id}::bigint
          `;
          this.deps.log.warn({ err, outboxId: row.id }, "outbox: ошибка публикации события");
        }
      }
    });

    return published;
  }

  async getStats(): Promise<DevOutboxStatsResponse> {
    const [row] = await this.deps.sql<{ pending: string; oldest: Date | null }[]>`
      select
        count(*)::text as pending,
        min(created_at) as oldest
      from orders.outbox
      where published_at is null
    `;
    const oldestPendingAgeMs = row?.oldest ? Math.max(0, this.deps.clock.now().getTime() - row.oldest.getTime()) : null;
    return {
      pending: Number(row?.pending ?? 0),
      oldestPendingAgeMs,
      publishedTotal: this.publishedTotal,
      paused: this.paused,
      relayInstance: this.deps.instanceId,
    };
  }
}
