import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  ApproachMode,
  DevRouteInspectBody,
  DevRouteInspectResponse,
  DevRoutingHealthResponse,
  DevTableRequestBody,
  DevTableResponse,
  LatLon,
  RouteCandidate,
  RouteRequestBody,
  RouteResponse,
  SnapRequestBody,
  SnapResponse,
} from "@taxi/contracts";
import { computeRouteBbox, decodePolyline, distanceMeters, encodePolyline, haversineMeters } from "@taxi/geo";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { OsrmClient, type RawOsrmRouteResult, type RawSnappedPoint, type RoutingProvider } from "./osrm.client";

const MIN_STRAIGHT_DISTANCE_M = 100;
const MAX_STRAIGHT_DISTANCE_M = 150_000;
const SNAP_WARN_DISTANCE_M = 300;
const SNAP_MAX_DISTANCE_M = 1_000;

const ROUTE_CACHE_TTL_S = 1_800; // 30 мин
const NEAREST_CACHE_TTL_S = 86_400; // 24 ч

/** Запасная оценка при недоступном OSRM: коэффициент извилистости 1,35 и средняя скорость по городу 25 км/ч. */
const FALLBACK_DETOUR_FACTOR = 1.35;
const FALLBACK_SPEED_MPS = 25_000 / 3_600;

export type EtaMultiplierContext = {
  etaFactor: number;
  etaLabel: string | null;
};

function readActiveGraphVersion(fallbackVersion: string): string {
  try {
    const versionFile = resolve(import.meta.dirname, "../../../../../infra/data/osrm/active-version.txt");
    if (existsSync(versionFile)) {
      const text = readFileSync(versionFile, "utf8").trim();
      if (text) return text;
    }
  } catch {
    // в тестах или до сборки графа берём версию из конфига
  }
  return fallbackVersion;
}

export class RoutingService {
  private readonly deps: Pick<AppDeps, "config" | "redis" | "clock" | "log">;
  private readonly provider: RoutingProvider;
  private readonly osrmClient: OsrmClient | null;
  private graphVersion: string;

  constructor(
    deps: Pick<AppDeps, "config" | "redis" | "clock" | "log">,
    opts: { provider?: RoutingProvider; graphVersion?: string } = {},
  ) {
    this.deps = deps;
    if (opts.provider) {
      this.provider = opts.provider;
      this.osrmClient = opts.provider instanceof OsrmClient ? opts.provider : null;
    } else {
      const client = new OsrmClient({
        baseUrl: deps.config.osrm.baseUrl,
        timeoutMs: deps.config.osrm.timeoutMs,
        clock: deps.clock,
      });
      this.provider = client;
      this.osrmClient = client;
    }
    this.graphVersion = opts.graphVersion ?? readActiveGraphVersion(deps.config.osrm.graphVersion);
  }

  getGraphVersion(): string {
    return this.graphVersion;
  }

  setGraphVersionForTest(v: string): void {
    this.graphVersion = v;
  }

  forceOpenBreaker(durationMs = 15_000): void {
    this.osrmClient?.breaker.forceOpen(durationMs, "Принудительно открыт через dev API");
  }

  resetBreaker(): void {
    this.osrmClient?.breaker.reset();
  }

  getHealth(): DevRoutingHealthResponse {
    const snap = this.osrmClient?.breaker.snapshot() ?? {
      state: "closed" as const,
      failures: 0,
      p50Ms: null,
      p95Ms: null,
      lastError: null,
      openedUntil: null,
    };

    return {
      baseUrl: this.provider.baseUrl,
      graphVersion: this.graphVersion,
      state: snap.state,
      failures: snap.failures,
      p50Ms: snap.p50Ms,
      p95Ms: snap.p95Ms,
      lastError: snap.lastError,
      openedUntil: snap.openedUntil,
    };
  }

  private async readCache<T>(key: string): Promise<T | null> {
    try {
      const raw = await this.deps.redis.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  private async writeCache(key: string, value: unknown, ttlS: number): Promise<void> {
    try {
      await this.deps.redis.set(key, JSON.stringify(value), "EX", ttlS);
    } catch {
      // Redis — ускоритель, сбой записи кэша не ломает ответ
    }
  }

  async snapPoint(body: SnapRequestBody): Promise<SnapResponse> {
    const cacheKey = `nearest:v${this.graphVersion}:${body.point.lat.toFixed(5)},${body.point.lon.toFixed(5)}`;
    let snapped = await this.readCache<RawSnappedPoint>(cacheKey);

    if (!snapped) {
      snapped = await this.provider.nearest(body.point);
      await this.writeCache(cacheKey, snapped, NEAREST_CACHE_TTL_S);
    }

    if (snapped.distanceM > SNAP_MAX_DISTANCE_M) {
      throw new DomainError(
        "POINT_NOT_ROUTABLE",
        `Точка слишком далеко от ближайшей дороги (${snapped.distanceM} м > 1000 м)`,
        422,
        { distanceM: snapped.distanceM },
      );
    }

    const label = body.purpose === "pickup" ? "подачи" : "назначения";
    const warning =
      snapped.distanceM > SNAP_WARN_DISTANCE_M
        ? `Точка ${label} далеко от дороги (${snapped.distanceM} м) — уточните место на карте`
        : null;

    return {
      snapped: snapped.location,
      distanceM: snapped.distanceM,
      roadName: snapped.roadName,
      warning,
    };
  }

  private validateEndpointsDistance(pickup: LatLon, dropoff: LatLon): void {
    const straightM = distanceMeters(pickup, dropoff);
    if (straightM < MIN_STRAIGHT_DISTANCE_M) {
      throw new DomainError(
        "TOO_CLOSE",
        `Точки подачи и назначения слишком близко (${straightM} м — минимум ${MIN_STRAIGHT_DISTANCE_M} м)`,
        422,
        { distanceM: straightM },
      );
    }
    if (straightM > MAX_STRAIGHT_DISTANCE_M) {
      throw new DomainError("TOO_FAR", `Расстояние превышает лимит 150 км (${Math.round(straightM / 1000)} км)`, 422, {
        distanceM: straightM,
      });
    }
  }

  private buildApproximateFallback(
    pickup: LatLon,
    dropoff: LatLon,
    eta: EtaMultiplierContext,
    startedMs: number,
  ): RouteResponse {
    const distanceM = Math.max(100, Math.round(haversineMeters(pickup, dropoff) * FALLBACK_DETOUR_FACTOR));
    const durationS = Math.max(60, Math.round(distanceM / FALLBACK_SPEED_MPS));
    const etaS = Math.max(60, Math.round(durationS * eta.etaFactor));
    const polyline6 = encodePolyline([pickup, dropoff], 6);
    const bbox = computeRouteBbox([pickup, dropoff]) ?? [pickup.lon, pickup.lat, dropoff.lon, dropoff.lat];

    return {
      routes: [
        {
          id: "r0",
          distanceM,
          durationS,
          etaS,
          etaFactor: eta.etaFactor,
          etaLabel: eta.etaLabel,
          polyline6,
          bbox,
          summary: "Приблизительная оценка (по прямой × 1,35)",
        },
      ],
      snapped: {
        pickup: { lat: pickup.lat, lon: pickup.lon, distanceM: 0, roadName: null },
        dropoff: { lat: dropoff.lat, lon: dropoff.lon, distanceM: 0, roadName: null },
      },
      warnings: ["Роутер дорог временно недоступен — расстояние и цена рассчитаны приблизительно, заказ заблокирован"],
      approximate: true,
      graphVersion: this.graphVersion,
      cached: false,
      tookMs: Math.round(performance.now() - startedMs),
    };
  }

  async computeRoute(
    body: RouteRequestBody,
    opts: { eta?: EtaMultiplierContext; allowApproximateFallback?: boolean } = {},
  ): Promise<RouteResponse> {
    const startedMs = performance.now();
    this.validateEndpointsDistance(body.pickup, body.dropoff);

    const eta: EtaMultiplierContext = opts.eta ?? { etaFactor: 1.0, etaLabel: null };
    const allowFallback = opts.allowApproximateFallback ?? true;

    const pKey = `${body.pickup.lat.toFixed(4)},${body.pickup.lon.toFixed(4)}`;
    const dKey = `${body.dropoff.lat.toFixed(4)},${body.dropoff.lon.toFixed(4)}`;
    const flagsKey = `${body.alternatives ? "alts" : "single"}:${body.approach}:${body.steps ? "steps" : "nosteps"}`;
    const cacheKey = `route:v${this.graphVersion}:car:${pKey}:${dKey}:${flagsKey}`;

    let raw = await this.readCache<Omit<RawOsrmRouteResult, "rawPayload">>(cacheKey);
    const cached = raw !== null;

    if (!raw) {
      try {
        const fresh = await this.provider.route({
          pickup: body.pickup,
          dropoff: body.dropoff,
          alternatives: body.alternatives,
          steps: body.steps,
          approach: body.approach,
          overview: "full",
        });
        raw = {
          routes: fresh.routes,
          pickupSnapped: fresh.pickupSnapped,
          dropoffSnapped: fresh.dropoffSnapped,
          curbFallbackUsed: fresh.curbFallbackUsed,
        };
        await this.writeCache(cacheKey, raw, ROUTE_CACHE_TTL_S);
      } catch (err) {
        if (err instanceof DomainError && err.code === "ROUTING_UNAVAILABLE" && allowFallback) {
          this.deps.log.warn({ err: err.message }, "OSRM недоступен — отдаю приблизительную оценку маршрута");
          return this.buildApproximateFallback(body.pickup, body.dropoff, eta, startedMs);
        }
        throw err;
      }
    }

    if (raw.pickupSnapped.distanceM > SNAP_MAX_DISTANCE_M) {
      throw new DomainError(
        "POINT_NOT_ROUTABLE",
        `Точка подачи находится слишком далеко от дороги (${raw.pickupSnapped.distanceM} м > 1000 м)`,
        422,
        { side: "pickup", distanceM: raw.pickupSnapped.distanceM },
      );
    }
    if (raw.dropoffSnapped.distanceM > SNAP_MAX_DISTANCE_M) {
      throw new DomainError(
        "POINT_NOT_ROUTABLE",
        `Точка назначения находится слишком далеко от дороги (${raw.dropoffSnapped.distanceM} м > 1000 м)`,
        422,
        { side: "dropoff", distanceM: raw.dropoffSnapped.distanceM },
      );
    }

    const warnings: string[] = [];
    if (raw.pickupSnapped.distanceM > SNAP_WARN_DISTANCE_M) {
      warnings.push(`Точка подачи далеко от дороги (${raw.pickupSnapped.distanceM} м) — уточните место подачи`);
    }
    if (raw.dropoffSnapped.distanceM > SNAP_WARN_DISTANCE_M) {
      warnings.push(`Точка назначения далеко от дороги (${raw.dropoffSnapped.distanceM} м)`);
    }
    if (raw.curbFallbackUsed) {
      warnings.push("Подъезд строго к правому бордюру невозможен — маршрут построен без ограничения стороны улицы");
    }

    const routes: RouteCandidate[] = raw.routes.map((r, idx) => {
      const decoded = decodePolyline(r.polyline6, 6);
      const bbox = computeRouteBbox(decoded) ?? [
        Math.min(body.pickup.lon, body.dropoff.lon),
        Math.min(body.pickup.lat, body.dropoff.lat),
        Math.max(body.pickup.lon, body.dropoff.lon),
        Math.max(body.pickup.lat, body.dropoff.lat),
      ];

      return {
        id: `r${idx}`,
        distanceM: r.distanceM,
        durationS: r.durationS,
        etaS: Math.round(r.durationS * eta.etaFactor),
        etaFactor: eta.etaFactor,
        etaLabel: eta.etaLabel,
        polyline6: r.polyline6,
        bbox,
        summary: r.summary,
        ...(r.steps ? { steps: r.steps } : {}),
      };
    });

    const tookMs = Math.round(performance.now() - startedMs);
    this.deps.log.info(
      { graphVersion: this.graphVersion, cached, routesCount: routes.length, tookMs },
      "routing.route",
    );

    return {
      routes,
      snapped: {
        pickup: {
          lat: raw.pickupSnapped.location.lat,
          lon: raw.pickupSnapped.location.lon,
          distanceM: raw.pickupSnapped.distanceM,
          roadName: raw.pickupSnapped.roadName,
        },
        dropoff: {
          lat: raw.dropoffSnapped.location.lat,
          lon: raw.dropoffSnapped.location.lon,
          distanceM: raw.dropoffSnapped.distanceM,
          roadName: raw.dropoffSnapped.roadName,
        },
      },
      warnings,
      approximate: false,
      graphVersion: this.graphVersion,
      cached,
      tookMs,
    };
  }

  async computeEtaToPickup(
    sources: readonly LatLon[],
    pickup: LatLon,
    sourceBearings?: ReadonlyArray<number | null>,
  ): Promise<Array<{ durationS: number | null; distanceM: number | null }>> {
    if (sources.length === 0) return [];
    const matrix = await this.provider.table(sources, [pickup], sourceBearings);
    return sources.map((_, idx) => ({
      durationS: matrix.durationsS[idx]?.[0] ?? null,
      distanceM: matrix.distancesM[idx]?.[0] ?? null,
    }));
  }

  async computeTable(body: DevTableRequestBody): Promise<DevTableResponse> {
    const t0 = performance.now();
    const matrix = await this.provider.table(body.sources, body.destinations);
    const tableTookMs = Math.round(performance.now() - t0);

    let individualRoutesTookMs: number | null = null;
    let individualDurationsS: Array<number | null> | null = null;

    if (body.compareWithIndividualRoutes && body.destinations[0]) {
      const dest = body.destinations[0];
      const r0 = performance.now();
      individualDurationsS = [];
      for (const src of body.sources) {
        if (distanceMeters(src, dest) < 20) {
          individualDurationsS.push(0);
          continue;
        }
        try {
          const single = await this.provider.route({
            pickup: src,
            dropoff: dest,
            alternatives: false,
            steps: false,
            approach: "unrestricted",
            overview: "simplified",
          });
          individualDurationsS.push(single.routes[0]?.durationS ?? null);
        } catch {
          individualDurationsS.push(null);
        }
      }
      individualRoutesTookMs = Math.round(performance.now() - r0);
    }

    return {
      durationsS: matrix.durationsS,
      distancesM: matrix.distancesM,
      tableTookMs,
      individualRoutesTookMs,
      individualDurationsS,
      graphVersion: this.graphVersion,
    };
  }

  async inspectRoute(body: DevRouteInspectBody, eta?: EtaMultiplierContext): Promise<DevRouteInspectResponse> {
    this.validateEndpointsDistance(body.pickup, body.dropoff);
    const [fullRes, simpRes, normalized] = await Promise.all([
      this.provider.route({
        pickup: body.pickup,
        dropoff: body.dropoff,
        alternatives: body.alternatives,
        steps: true,
        approach: body.approach as ApproachMode,
        overview: "full",
      }),
      this.provider.route({
        pickup: body.pickup,
        dropoff: body.dropoff,
        alternatives: false,
        steps: false,
        approach: body.approach as ApproachMode,
        overview: "simplified",
      }),
      this.computeRoute(
        {
          pickup: body.pickup,
          dropoff: body.dropoff,
          alternatives: body.alternatives,
          steps: true,
          approach: body.approach,
        },
        { eta, allowApproximateFallback: false },
      ),
    ]);

    const fullVertices = decodePolyline(fullRes.routes[0]?.polyline6 ?? "", 6).length;
    const simpVertices = decodePolyline(simpRes.routes[0]?.polyline6 ?? "", 6).length;

    return {
      rawOsrm: fullRes.rawPayload,
      fullVertexCount: fullVertices,
      simplifiedVertexCount: simpVertices,
      normalized,
    };
  }

  async matchTrack(points: ReadonlyArray<{ lat: number; lon: number; timestampS: number; radiusM?: number }>): Promise<{
    segments: Array<{ polyline6: string; confidence: number; distanceM: number; durationS: number }>;
    unmatchedCount: number;
  }> {
    if (!this.osrmClient) return { segments: [], unmatchedCount: 0 };
    return this.osrmClient.match(points);
  }
}
