import type {
  LatLon,
  SurgeCellHistoryResponse,
  SurgeConfigDto,
  SurgeConversionResponse,
  SurgeHeatmapResponse,
  SurgeTickResult,
  UpdateSurgeConfigBody,
} from "@taxi/contracts";
import { H3_DRIVER_CELL_RES, h3ChildrenCells, h3GridDisk, pointToH3Cell } from "@taxi/geo";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import { withLease } from "../../platform/jobs/lease";
import { getServiceAreas } from "../geo";
import type { RealtimeService } from "../realtime";
import { cellR9Key } from "../tracking";
import {
  computeSurgeBatch,
  type SurgeCellMemory,
  type SurgeCellSignals,
  type SurgeCurvePoint,
  type SurgeWeights,
} from "./surge-calculator";

const SURGE_PUBLISH_TTL_S = 120; // fail-safe: без обновления > 120 с все цены возвращаются к ×1.0
const DEMAND_HLL_TTL_S = 900; // 15 мин для минутных HLL-ключей
const STATE_MEMORY_TTL_S = 3600; // 1 ч память EWMA и гистерезиса

export const surgeDemandHllKey = (area: string, cell: string, epochMin: number) =>
  `surge:dem:${area}:${cell}:${epochMin}`;
export const surgeActiveCellsKey = (area: string) => `surge:active:${area}`;
export const surgeStateKey = (area: string) => `surge:${area}:state`;
export const surgeCurrentKey = (area: string) => `surge:${area}:current`;
export const surgeMetaKey = (area: string) => `surge:${area}:meta`;
export const surgeOverrideKey = (area: string, cell: string) => `surge:override:${area}:${cell}`;

export type SurgeLookupResult = {
  multiplier: number;
  cell: string;
  version: number;
  confirmThreshold: number;
  requiresConfirmation: boolean;
  explanation: string;
};

/**
 * Сервис динамического ценообразования (Фаза 11):
 * - учитывает уникальные «глаза» (eyeballs) через Redis HyperLogLog `PFADD`/`PFCOUNT`;
 * - каждые 30 с (под арендой `lock:job:surge:{area}`) считает давление, EWMA, пространственное сглаживание и гистерезис;
 * - пишет `surge:{area}:current` с TTL 120 с (fail-safe: сбой → ×1,0 везде, никогда не дороже);
 * - сохраняет историю активных ячеек в `surge.snapshots` и конфигов в `surge.config_history`.
 */
export class SurgeService {
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">,
    private readonly realtime: RealtimeService,
  ) {}

  startBackgroundJob(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.runTick(this.deps.config.serviceArea).catch((err) =>
        this.deps.log.warn({ err }, "surge tick background error"),
      );
    }, 30_000);
    this.tickTimer.unref();
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private async resolveAreaId(areaCode: string): Promise<{ id: string; code: string }> {
    const { body } = await getServiceAreas(this.deps);
    const found = body.features.find((f) => f.properties.code === areaCode) ?? body.features[0];
    if (!found) throw new DomainError("NOT_FOUND", `Зона обслуживания ${areaCode} не найдена`, 404);
    return { id: found.id, code: found.properties.code };
  }

  async getConfig(areaCode?: string): Promise<SurgeConfigDto> {
    const area = await this.resolveAreaId(areaCode ?? this.deps.config.serviceArea);
    await this.deps.sql`
      insert into surge.config (service_area_id) values (${area.id}::uuid) on conflict do nothing
    `;
    const [row] = await this.deps.sql<
      Array<{
        serviceAreaId: string;
        enabled: boolean;
        emergency: boolean;
        resolution: number;
        tickS: number;
        windowS: number;
        weights: unknown;
        alpha: number;
        beta: number;
        ewmaLambda: number;
        spatialWeight: number;
        hysteresisStep: string;
        curve: unknown;
        maxMultiplier: string;
        confirmThreshold: string;
        minDemand: number;
        version: number;
        updatedAt: Date;
        updatedBy: string;
      }>
    >`
      select
        service_area_id as "serviceAreaId",
        enabled,
        emergency,
        resolution,
        tick_s as "tickS",
        window_s as "windowS",
        weights,
        alpha,
        beta,
        ewma_lambda as "ewmaLambda",
        spatial_weight as "spatialWeight",
        hysteresis_step::text as "hysteresisStep",
        curve,
        max_multiplier::text as "maxMultiplier",
        confirm_threshold::text as "confirmThreshold",
        min_demand as "minDemand",
        version,
        updated_at as "updatedAt",
        updated_by as "updatedBy"
      from surge.config
      where service_area_id = ${area.id}::uuid
    `;
    if (!row) throw new DomainError("NOT_FOUND", "Конфигурация surge не найдена", 404);

    return {
      serviceAreaId: row.serviceAreaId,
      areaCode: area.code,
      enabled: row.enabled,
      emergency: row.emergency,
      resolution: row.resolution,
      tickS: row.tickS,
      windowS: row.windowS,
      weights: row.weights as SurgeWeights,
      alpha: Number(row.alpha),
      beta: Number(row.beta),
      ewmaLambda: Number(row.ewmaLambda),
      spatialWeight: Number(row.spatialWeight),
      hysteresisStep: Number(row.hysteresisStep),
      curve: row.curve as SurgeCurvePoint[],
      maxMultiplier: Number(row.maxMultiplier),
      confirmThreshold: Number(row.confirmThreshold),
      minDemand: row.minDemand,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy,
    };
  }

  async updateConfig(areaCode: string, body: UpdateSurgeConfigBody, changedBy: string): Promise<SurgeConfigDto> {
    const cur = await this.getConfig(areaCode);
    const now = this.deps.clock.now();
    const nextVersion = cur.version + 1;

    const merged: SurgeConfigDto = {
      ...cur,
      enabled: body.enabled ?? cur.enabled,
      emergency: body.emergency ?? cur.emergency,
      resolution: body.resolution ?? cur.resolution,
      tickS: body.tickS ?? cur.tickS,
      windowS: body.windowS ?? cur.windowS,
      weights: body.weights ?? cur.weights,
      alpha: body.alpha ?? cur.alpha,
      beta: body.beta ?? cur.beta,
      ewmaLambda: body.ewmaLambda ?? cur.ewmaLambda,
      spatialWeight: body.spatialWeight ?? cur.spatialWeight,
      hysteresisStep: body.hysteresisStep ?? cur.hysteresisStep,
      curve: body.curve ?? cur.curve,
      maxMultiplier: body.maxMultiplier ?? cur.maxMultiplier,
      confirmThreshold: body.confirmThreshold ?? cur.confirmThreshold,
      minDemand: body.minDemand ?? cur.minDemand,
      version: nextVersion,
      updatedAt: now.toISOString(),
      updatedBy: changedBy,
    };

    await this.deps.sql.begin(async (tx) => {
      await tx`
        update surge.config
        set
          enabled = ${merged.enabled},
          emergency = ${merged.emergency},
          resolution = ${merged.resolution},
          tick_s = ${merged.tickS},
          window_s = ${merged.windowS},
          weights = ${tx.json(merged.weights as never)},
          alpha = ${merged.alpha},
          beta = ${merged.beta},
          ewma_lambda = ${merged.ewmaLambda},
          spatial_weight = ${merged.spatialWeight},
          hysteresis_step = ${merged.hysteresisStep},
          curve = ${tx.json(merged.curve as never)},
          max_multiplier = ${merged.maxMultiplier},
          confirm_threshold = ${merged.confirmThreshold},
          min_demand = ${merged.minDemand},
          version = ${merged.version},
          updated_at = ${now},
          updated_by = ${changedBy}
        where service_area_id = ${merged.serviceAreaId}::uuid
      `;
      await tx`
        insert into surge.config_history (id, service_area_id, version, changed_by, reason, snapshot, created_at)
        values (${newId()}::uuid, ${merged.serviceAreaId}::uuid, ${merged.version}, ${changedBy}, ${body.reason ?? ""}, ${tx.json(merged as never)}, ${now})
      `;
    });

    if (merged.emergency || !merged.enabled) {
      await this.deps.redis.del(surgeCurrentKey(merged.areaCode), surgeStateKey(merged.areaCode));
      await this.deps.redis.hset(surgeMetaKey(merged.areaCode), {
        version: String(nextVersion),
        computedAt: now.toISOString(),
        emergency: merged.emergency ? "1" : "0",
      });
      await this.deps.redis.expire(surgeMetaKey(merged.areaCode), SURGE_PUBLISH_TTL_S);
    }

    return merged;
  }

  async setEmergency(areaCode: string, enabled: boolean, changedBy: string, reason?: string): Promise<SurgeConfigDto> {
    return this.updateConfig(
      areaCode,
      { emergency: enabled, reason: reason ?? (enabled ? "emergency_on" : "emergency_off") },
      changedBy,
    );
  }

  /** Запись уникального сигнала спроса («глаза») в HyperLogLog Redis при каждом запросе quote. */
  async recordQuoteDemand(areaCode: string, pickup: LatLon, userId: string): Promise<string> {
    const cell = pointToH3Cell(pickup, 8);
    const epochMin = Math.floor(this.deps.clock.now().getTime() / 60_000);
    const key = surgeDemandHllKey(areaCode, cell, epochMin);
    try {
      await this.deps.redis
        .multi()
        .pfadd(key, userId)
        .expire(key, DEMAND_HLL_TTL_S)
        .sadd(surgeActiveCellsKey(areaCode), cell)
        .expire(surgeActiveCellsKey(areaCode), DEMAND_HLL_TTL_S)
        .exec();
    } catch {
      // Fail-safe: сбой записи спроса не должен ломать выдачу quote
    }
    return cell;
  }

  /** Чтение коэффициента для точки подачи. Fail-safe: при любом сбое или emergency возвращает ×1,0! */
  async getSurgeForPoint(areaCode: string, pickup: LatLon): Promise<SurgeLookupResult> {
    const cell = pointToH3Cell(pickup, 8);
    const defaultRes: SurgeLookupResult = {
      multiplier: 1.0,
      cell,
      version: 0,
      confirmThreshold: 1.5,
      requiresConfirmation: false,
      explanation: "Обычный спрос",
    };

    try {
      const cfg = await this.getConfig(areaCode);
      if (!cfg.enabled || cfg.emergency) return { ...defaultRes, confirmThreshold: cfg.confirmThreshold };

      // 1. Проверяем dev-override
      const ov = await this.deps.redis.get(surgeOverrideKey(areaCode, cell));
      if (ov) {
        const m = Math.min(cfg.maxMultiplier, Math.max(1.0, Number(ov)));
        if (Number.isFinite(m) && m > 1.0) {
          return {
            multiplier: Math.round(m * 10) / 10,
            cell,
            version: cfg.version,
            confirmThreshold: cfg.confirmThreshold,
            requiresConfirmation: m >= cfg.confirmThreshold,
            explanation: "Сейчас рядом много заказов и мало свободных машин",
          };
        }
      }

      // 2. Читаем опубликованный хэш с TTL 120 с (истёк → fail-safe ×1,0)
      const [rawM, meta] = await Promise.all([
        this.deps.redis.hget(surgeCurrentKey(areaCode), cell),
        this.deps.redis.hgetall(surgeMetaKey(areaCode)),
      ]);
      if (!rawM || meta.emergency === "1") {
        return { ...defaultRes, version: Number(meta.version ?? 0), confirmThreshold: cfg.confirmThreshold };
      }

      const m = Math.min(cfg.maxMultiplier, Math.max(1.0, Number(rawM)));
      const version = Number(meta.version ?? 0);
      return {
        multiplier: Math.round(m * 10) / 10,
        cell,
        version,
        confirmThreshold: cfg.confirmThreshold,
        requiresConfirmation: m >= cfg.confirmThreshold,
        explanation: m > 1.0 ? "Сейчас рядом много заказов и мало свободных машин" : "Обычный спрос",
      };
    } catch {
      return defaultRes;
    }
  }

  async setDevOverride(areaCode: string, cell: string, multiplier: number, ttlS: number): Promise<void> {
    if (multiplier <= 1.0) {
      await this.deps.redis.del(surgeOverrideKey(areaCode, cell));
      return;
    }
    await this.deps.redis.set(surgeOverrideKey(areaCode, cell), String(multiplier.toFixed(2)), "EX", ttlS);
  }

  async getHeatmap(areaCode?: string): Promise<SurgeHeatmapResponse> {
    const code = areaCode ?? this.deps.config.serviceArea;
    const cfg = await this.getConfig(code);
    if (cfg.emergency || !cfg.enabled) {
      return {
        area: code,
        version: cfg.version,
        computedAt: cfg.updatedAt,
        res: cfg.resolution,
        emergency: cfg.emergency,
        cells: [],
      };
    }

    const [currentMap, meta] = await Promise.all([
      this.deps.redis.hgetall(surgeCurrentKey(code)),
      this.deps.redis.hgetall(surgeMetaKey(code)),
    ]);

    const cells = Object.entries(currentMap)
      .map(([h3, mStr]) => ({ h3, m: Number(mStr) }))
      .filter((c) => Number.isFinite(c.m) && c.m > 1.0)
      .sort((a, b) => b.m - a.m);

    return {
      area: code,
      version: Number(meta.version ?? 0),
      computedAt: meta.computedAt ?? null,
      res: cfg.resolution,
      emergency: false,
      cells,
    };
  }

  /**
   * Конвейер расчёта surge по активным ячейкам H3 r8 (под арендой лидерства `lock:job:surge:{area}`).
   */
  async runTick(areaCode?: string): Promise<SurgeTickResult> {
    const started = performance.now();
    const code = areaCode ?? this.deps.config.serviceArea;
    const cfg = await this.getConfig(code);

    const lease = await withLease(this.deps.redis, `surge:${code}`, 25_000, async () => {
      const now = this.deps.clock.now();
      const epochMin = Math.floor(now.getTime() / 60_000);
      const windowMinutes = Math.max(1, Math.round(cfg.windowS / 60));
      const tenMinAgo = new Date(now.getTime() - 10 * 60_000);

      // 1. Собираем активные ячейки из Redis + ищущих/несостоявшихся заказов в PostgreSQL
      const [redisActive, prevStateRaw, searchingRows, unfulfilledRows] = await Promise.all([
        this.deps.redis.smembers(surgeActiveCellsKey(code)),
        this.deps.redis.hgetall(surgeStateKey(code)),
        this.deps.sql<Array<{ cell: string; cnt: string }>>`
          select pickup_h3_r8 as cell, count(*)::text as cnt
          from orders.orders
          where service_area_id = ${cfg.serviceAreaId}::uuid
            and status = 'searching'
            and pickup_h3_r8 is not null
          group by pickup_h3_r8
        `,
        this.deps.sql<Array<{ cell: string; cnt: string }>>`
          select pickup_h3_r8 as cell, count(*)::text as cnt
          from orders.orders
          where service_area_id = ${cfg.serviceAreaId}::uuid
            and status = 'no_drivers_found'
            and pickup_h3_r8 is not null
            and created_at >= ${tenMinAgo}
          group by pickup_h3_r8
        `,
      ]);

      const searchingMap = new Map(searchingRows.map((r) => [r.cell, Number(r.cnt)]));
      const unfulfilledMap = new Map(unfulfilledRows.map((r) => [r.cell, Number(r.cnt)]));

      const activeSet = new Set<string>([
        ...redisActive,
        ...Object.keys(prevStateRaw),
        ...searchingMap.keys(),
        ...unfulfilledMap.keys(),
      ]);
      const activeCells = [...activeSet];

      if (activeCells.length === 0) {
        await this.deps.redis.del(surgeCurrentKey(code));
        return { version: 0, activeCells: 0, surgedCells: 0, maxMultiplier: 1.0 };
      }

      // 2. Считаем eyeballs (PFCOUNT по окну минут) и предложение (SCARD дочерних r9 ячеек + соседи) пайплайном Redis
      const pipe = this.deps.redis.pipeline();
      const cellR9Counts: Array<{
        cell: string;
        ownChildCount: number;
        neighborChildCount: number;
        neighbors: string[];
      }> = [];

      for (const cell of activeCells) {
        const hllKeys: string[] = [];
        for (let m = 0; m < windowMinutes; m++) {
          hllKeys.push(surgeDemandHllKey(code, cell, epochMin - m));
        }
        pipe.pfcount(...hllKeys);

        const ownChildren = h3ChildrenCells(cell, H3_DRIVER_CELL_RES);
        for (const c9 of ownChildren) pipe.scard(cellR9Key(c9));

        const disk = h3GridDisk(cell, 1).filter((n) => n !== cell);
        let neighborChildrenTotal = 0;
        for (const nCell of disk) {
          const nChildren = h3ChildrenCells(nCell, H3_DRIVER_CELL_RES);
          neighborChildrenTotal += nChildren.length;
          for (const nc9 of nChildren) pipe.scard(cellR9Key(nc9));
        }
        cellR9Counts.push({
          cell,
          ownChildCount: ownChildren.length,
          neighborChildCount: neighborChildrenTotal,
          neighbors: disk,
        });
      }

      const pipeRes = (await pipe.exec()) ?? [];
      let cursor = 0;
      const signals: SurgeCellSignals[] = [];

      for (const entry of cellR9Counts) {
        const eyeballs = Number(pipeRes[cursor++]?.[1] ?? 0);
        let ownSupply = 0;
        for (let i = 0; i < entry.ownChildCount; i++) {
          ownSupply += Number(pipeRes[cursor++]?.[1] ?? 0);
        }
        let neighborSupply = 0;
        for (let i = 0; i < entry.neighborChildCount; i++) {
          neighborSupply += Number(pipeRes[cursor++]?.[1] ?? 0);
        }
        const effectiveSupply = ownSupply + neighborSupply * cfg.weights.neighborSupply;

        signals.push({
          h3: entry.cell,
          eyeballs,
          searching: searchingMap.get(entry.cell) ?? 0,
          unfulfilled: unfulfilledMap.get(entry.cell) ?? 0,
          supply: effectiveSupply,
          neighbors: entry.neighbors,
        });
      }

      const memory = new Map<string, SurgeCellMemory>();
      for (const [k, raw] of Object.entries(prevStateRaw)) {
        try {
          memory.set(k, JSON.parse(raw) as SurgeCellMemory);
        } catch {
          // игнорируем повреждённую запись
        }
      }

      // 3. Чистый расчёт surge (кривая → EWMA → пространственное сглаживание → гистерезис)
      const results = computeSurgeBatch(signals, memory, {
        enabled: cfg.enabled,
        emergency: cfg.emergency,
        weights: cfg.weights,
        alpha: cfg.alpha,
        beta: cfg.beta,
        ewmaLambda: cfg.ewmaLambda,
        spatialWeight: cfg.spatialWeight,
        hysteresisStep: cfg.hysteresisStep,
        curve: cfg.curve,
        maxMultiplier: cfg.maxMultiplier,
        minDemand: cfg.minDemand,
      });

      // 4. Записываем в Redis (`surge:{area}:current` с fail-safe TTL 120 с + дельта)
      const prevPublished = await this.deps.redis.hgetall(surgeCurrentKey(code));
      const nextVersion = await this.deps.redis.hincrby(surgeMetaKey(code), "version", 1);

      const writeMulti = this.deps.redis.multi();
      writeMulti.del(surgeCurrentKey(code));

      const changed: Array<{ h3: string; m: number }> = [];
      const removed: string[] = [];
      let maxMultiplier = 1.0;
      let surgedCells = 0;

      for (const r of results) {
        if (r.publishedMultiplier > 1.0) {
          surgedCells += 1;
          if (r.publishedMultiplier > maxMultiplier) maxMultiplier = r.publishedMultiplier;
          writeMulti.hset(surgeCurrentKey(code), r.h3, r.publishedMultiplier.toFixed(1));
          if (Number(prevPublished[r.h3] ?? 1.0) !== r.publishedMultiplier) {
            changed.push({ h3: r.h3, m: r.publishedMultiplier });
          }
        } else if (prevPublished[r.h3]) {
          removed.push(r.h3);
        }
        writeMulti.hset(surgeStateKey(code), r.h3, JSON.stringify(r.nextMemory));
      }

      writeMulti.expire(surgeCurrentKey(code), SURGE_PUBLISH_TTL_S);
      writeMulti.expire(surgeStateKey(code), STATE_MEMORY_TTL_S);
      writeMulti.hset(surgeMetaKey(code), {
        computedAt: now.toISOString(),
        emergency: cfg.emergency ? "1" : "0",
      });
      writeMulti.expire(surgeMetaKey(code), SURGE_PUBLISH_TTL_S);
      await writeMulti.exec();

      // 5. Сохраняем снимок активных ячеек в surge.snapshots
      const toPersist = results.filter((r) => r.demand > 0 || r.publishedMultiplier > 1.0);
      for (const r of toPersist) {
        const h3BigInt = BigInt(`0x${r.h3}`).toString();
        await this.deps.sql`
          insert into surge.snapshots (
            service_area_id, computed_at, h3_cell, eyeballs, searching, unfulfilled,
            supply, pressure, raw_multiplier, smoothed_multiplier, published_multiplier
          )
          values (
            ${cfg.serviceAreaId}::uuid, ${now}, ${h3BigInt}::bigint,
            ${r.eyeballs}, ${r.searching}, ${r.unfulfilled},
            ${r.supply}, ${r.pressure}, ${r.rawMultiplier}, ${r.smoothedMultiplier}, ${r.publishedMultiplier}
          )
          on conflict do nothing
        `;
      }

      if (changed.length > 0 || removed.length > 0) {
        this.realtime.publishToRoom("driver", `area:${code}:drivers`, "surge.heatmap.updated", {
          version: nextVersion,
          computedAt: now.toISOString(),
          changed,
          removed,
        });
      }
      this.realtime.publishToRoom("admin", "admin:live", "admin.surge.tick", {
        area: code,
        version: nextVersion,
        activeCells: activeCells.length,
        surgedCells,
        maxMultiplier,
        at: now.toISOString(),
      });

      return { version: nextVersion, activeCells: activeCells.length, surgedCells, maxMultiplier };
    });

    const tookMs = Math.round((performance.now() - started) * 10) / 10;
    if (!lease.acquired) {
      return { area: code, version: 0, activeCells: 0, surgedCells: 0, maxMultiplier: 1.0, tookMs };
    }
    return { area: code, ...lease.value, tookMs };
  }

  async getCellHistory(h3: string, from: Date, to: Date): Promise<SurgeCellHistoryResponse> {
    const h3BigInt = BigInt(`0x${h3}`).toString();
    const rows = await this.deps.sql<
      Array<{
        computedAt: Date;
        eyeballs: number;
        searching: number;
        unfulfilled: number;
        supply: number;
        pressure: number;
        rawMultiplier: string;
        smoothedMultiplier: string;
        publishedMultiplier: string;
      }>
    >`
      select
        computed_at as "computedAt",
        eyeballs, searching, unfulfilled, supply, pressure,
        raw_multiplier::text as "rawMultiplier",
        smoothed_multiplier::text as "smoothedMultiplier",
        published_multiplier::text as "publishedMultiplier"
      from surge.snapshots
      where h3_cell = ${h3BigInt}::bigint
        and computed_at between ${from} and ${to}
      order by computed_at asc
      limit 500
    `;
    return {
      h3,
      points: rows.map((r) => ({
        computedAt: r.computedAt.toISOString(),
        eyeballs: r.eyeballs,
        searching: r.searching,
        unfulfilled: r.unfulfilled,
        supply: Number(r.supply),
        pressure: Number(r.pressure),
        rawMultiplier: Number(r.rawMultiplier),
        smoothedMultiplier: Number(r.smoothedMultiplier),
        publishedMultiplier: Number(r.publishedMultiplier),
      })),
    };
  }

  /** Конверсия quotes → orders по корзинам коэффициента surge (`width_bucket`, §11.1-H). */
  async getConversionByBuckets(from: Date, to: Date): Promise<SurgeConversionResponse> {
    const rows = await this.deps.sql<Array<{ b: number; quotes: string; orders: string }>>`
      select
        width_bucket(surge_multiplier::numeric, 1.0, 2.5, 5) as b,
        count(*)::text as quotes,
        count(*) filter (where consumed_at is not null)::text as orders
      from pricing.fare_quotes
      where created_at between ${from} and ${to}
      group by b
      order by b asc
    `;

    const ranges: Record<number, [number, number, string]> = {
      0: [1.0, 1.0, "×1.0"],
      1: [1.0, 1.3, "×1.0–1.3"],
      2: [1.3, 1.6, "×1.3–1.6"],
      3: [1.6, 1.9, "×1.6–1.9"],
      4: [1.9, 2.2, "×1.9–2.2"],
      5: [2.2, 2.5, "×2.2–2.5"],
      6: [2.5, 5.0, "×2.5+"],
    };

    return {
      buckets: rows.map((r) => {
        const meta = ranges[r.b] ?? [1.0, 5.0, `bucket-${r.b}`];
        const qCnt = Number(r.quotes);
        const oCnt = Number(r.orders);
        return {
          bucket: meta[2],
          minMultiplier: meta[0],
          maxMultiplier: meta[1],
          quotesCount: qCnt,
          ordersCount: oCnt,
          conversionRate: qCnt > 0 ? Math.round((oCnt / qCnt) * 1000) / 1000 : 0,
        };
      }),
    };
  }
}
