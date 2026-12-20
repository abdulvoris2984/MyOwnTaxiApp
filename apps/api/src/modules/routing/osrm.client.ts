import type { ApproachMode, LatLon, RouteStepItem } from "@taxi/contracts";
import type { Clock } from "../../platform/clock";
import { DomainError } from "../../platform/errors";
import { CircuitBreaker, CircuitOpenError } from "../../platform/resilience/circuit-breaker";

/** Простой семафор ограничения параллельных запросов к OSRM, чтобы всплеск не забил сокеты роутера. */
function createSemaphore(maxConcurrent: number) {
  let active = 0;
  const queue: Array<() => void> = [];

  return async function withPermit<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next) next();
    }
  };
}

type OsrmWaypoint = {
  location: [number, number];
  distance: number;
  name?: string;
  hint?: string;
};

type OsrmStep = {
  name?: string;
  distance: number;
  duration: number;
  maneuver?: {
    type?: string;
    modifier?: string;
    location?: [number, number];
  };
};

type OsrmLeg = {
  distance: number;
  duration: number;
  summary?: string;
  steps?: OsrmStep[];
};

type OsrmRoute = {
  distance: number;
  duration: number;
  weight?: number;
  geometry: string;
  legs?: OsrmLeg[];
};

type OsrmNearestPayload = {
  code?: string;
  message?: string;
  waypoints?: OsrmWaypoint[];
};

type OsrmRoutePayload = {
  code?: string;
  message?: string;
  routes?: OsrmRoute[];
  waypoints?: OsrmWaypoint[];
};

type OsrmTablePayload = {
  code?: string;
  message?: string;
  durations?: Array<Array<number | null>>;
  distances?: Array<Array<number | null>>;
};

type OsrmMatchPayload = {
  code?: string;
  message?: string;
  matchings?: Array<{
    confidence: number;
    distance: number;
    duration: number;
    geometry: string;
  }>;
  tracepoints?: Array<{ location: [number, number] } | null>;
};

export type MatchTrackPoint = {
  lat: number;
  lon: number;
  timestampS: number;
  radiusM?: number;
};

export type RawOsrmMatchResult = {
  segments: Array<{ polyline6: string; confidence: number; distanceM: number; durationS: number }>;
  unmatchedCount: number;
};

export type RawSnappedPoint = {
  location: LatLon;
  distanceM: number;
  roadName: string | null;
};

export type RawOsrmRouteResult = {
  routes: Array<{
    distanceM: number;
    durationS: number;
    polyline6: string;
    summary: string;
    steps?: RouteStepItem[];
  }>;
  pickupSnapped: RawSnappedPoint;
  dropoffSnapped: RawSnappedPoint;
  curbFallbackUsed: boolean;
  rawPayload: unknown;
};

export type RawOsrmTableResult = {
  durationsS: Array<Array<number | null>>;
  distancesM: Array<Array<number | null>>;
};

export interface RoutingProvider {
  readonly baseUrl: string;
  nearest(point: LatLon): Promise<RawSnappedPoint>;
  route(params: {
    pickup: LatLon;
    dropoff: LatLon;
    alternatives: boolean;
    steps: boolean;
    approach: ApproachMode;
    overview?: "full" | "simplified";
  }): Promise<RawOsrmRouteResult>;
  table(
    sources: readonly LatLon[],
    destinations: readonly LatLon[],
    sourceBearings?: ReadonlyArray<number | null>,
  ): Promise<RawOsrmTableResult>;
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function formatStepInstruction(step: OsrmStep): string {
  const type = step.maneuver?.type ?? "continue";
  const mod = step.maneuver?.modifier;
  const road = step.name?.trim() ? ` на «${step.name.trim()}»` : "";

  if (type === "depart") return `Начните движение${road}`;
  if (type === "arrive") return "Вы прибыли в точку назначения";
  if (type === "roundabout" || type === "rotary") return `Круговое движение${road}`;
  if (type === "uturn" || mod === "uturn") return `Развернитесь${road}`;
  if (mod === "left" || mod === "sharp left" || mod === "slight left") return `Поверните налево${road}`;
  if (mod === "right" || mod === "sharp right" || mod === "slight right") return `Поверните направо${road}`;
  return `Двигайтесь прямо${road}`;
}

function mapOsrmErrorCode(code: string | undefined, message?: string): DomainError {
  if (code === "NoRoute") {
    return new DomainError(
      "ROUTE_NOT_FOUND",
      "Не удалось построить автомобильный маршрут между точками — выберите точку ближе к дороге",
      422,
      { osrmCode: code, osrmMessage: message },
    );
  }
  if (code === "NoSegment") {
    return new DomainError(
      "POINT_NOT_ROUTABLE",
      "Рядом с указанной точкой нет автомобильных дорог в графе города",
      422,
      { osrmCode: code, osrmMessage: message },
    );
  }
  return new DomainError("VALIDATION_FAILED", message ?? `Ошибка параметров маршрутизации (${code ?? "unknown"})`, 400);
}

/**
 * HTTP-адаптер к OSRM (в URL порядок координат ВСЕГДА lon,lat — ADR 0003).
 * Важно: доменные ответы OSRM 4xx (NoRoute / NoSegment) НЕ считаются поломкой сервера
 * и не открывают Circuit Breaker — выключатель реагирует только на таймауты, сеть и 5xx.
 */
export class OsrmClient implements RoutingProvider {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  readonly breaker: CircuitBreaker;
  private readonly withPermit = createSemaphore(16);

  constructor(opts: {
    baseUrl: string;
    timeoutMs: number;
    clock: Clock;
    failureThreshold?: number;
    cooldownMs?: number;
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs;
    this.breaker = new CircuitBreaker({
      name: "osrm",
      clock: opts.clock,
      failureThreshold: opts.failureThreshold ?? 3,
      cooldownMs: opts.cooldownMs ?? 15_000,
    });
  }

  private async fetchOsrmJson<T extends { code?: string; message?: string }>(url: URL, timeoutMs: number): Promise<T> {
    let domainErr: DomainError | null = null;

    try {
      return await this.withPermit(() =>
        this.breaker.execute(async () => {
          const res = await fetch(url, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
          });

          if (res.status >= 500) {
            throw new Error(`OSRM HTTP ${res.status}`);
          }

          const payload = (await res.json()) as T;
          if (!res.ok || payload.code !== "Ok") {
            // Сохраняем доменную ошибку (422) и НЕ роняем breaker!
            domainErr = mapOsrmErrorCode(payload.code, payload.message);
            return payload;
          }
          return payload;
        }),
      );
    } catch (err) {
      if (err instanceof CircuitOpenError) {
        throw new DomainError("ROUTING_UNAVAILABLE", "Роутер дорог временно отключён (circuit breaker открыт)", 503);
      }
      throw new DomainError("ROUTING_UNAVAILABLE", `Роутер дорог OSRM не ответил: ${(err as Error).message}`, 503);
    } finally {
      if (domainErr) {
        // biome-ignore lint/correctness/noUnsafeFinally: намеренно пробрасываем бизнес-ошибку 422 после закрытия успешного шага breaker'а
        throw domainErr;
      }
    }
  }

  async nearest(point: LatLon): Promise<RawSnappedPoint> {
    const coords = `${point.lon.toFixed(6)},${point.lat.toFixed(6)}`;
    const url = new URL(`${this.baseUrl}/nearest/v1/driving/${coords}`);
    url.searchParams.set("number", "1");

    const data = await this.fetchOsrmJson<OsrmNearestPayload>(url, this.timeoutMs);
    const wp = data.waypoints?.[0];
    if (!wp) {
      throw new DomainError("POINT_NOT_ROUTABLE", "Не удалось привязать точку к дороге", 422);
    }

    return {
      location: { lat: round6(wp.location[1]), lon: round6(wp.location[0]) },
      distanceM: Math.round(wp.distance),
      roadName: wp.name?.trim() || null,
    };
  }

  private async requestRouteOnce(params: {
    pickup: LatLon;
    dropoff: LatLon;
    alternatives: boolean;
    steps: boolean;
    approach: ApproachMode;
    overview: "full" | "simplified";
  }): Promise<OsrmRoutePayload> {
    const coords = `${params.pickup.lon.toFixed(6)},${params.pickup.lat.toFixed(6)};${params.dropoff.lon.toFixed(6)},${params.dropoff.lat.toFixed(6)}`;
    const url = new URL(`${this.baseUrl}/route/v1/driving/${coords}`);
    url.searchParams.set("overview", params.overview);
    url.searchParams.set("geometries", "polyline6");
    url.searchParams.set("steps", params.steps ? "true" : "false");
    url.searchParams.set("alternatives", params.alternatives ? "2" : "false");
    url.searchParams.set("approaches", `${params.approach};${params.approach}`);

    return this.fetchOsrmJson<OsrmRoutePayload>(url, this.timeoutMs);
  }

  async route(params: {
    pickup: LatLon;
    dropoff: LatLon;
    alternatives: boolean;
    steps: boolean;
    approach: ApproachMode;
    overview?: "full" | "simplified";
  }): Promise<RawOsrmRouteResult> {
    const overview = params.overview ?? "full";
    let payload: OsrmRoutePayload;
    let curbFallbackUsed = false;

    try {
      payload = await this.requestRouteOnce({ ...params, overview });
    } catch (err) {
      // В тупиковом дворе с односторонним проездом строгий curb иногда не находит разворота — пробуем unrestricted
      if (err instanceof DomainError && err.code === "ROUTE_NOT_FOUND" && params.approach === "curb") {
        payload = await this.requestRouteOnce({ ...params, approach: "unrestricted", overview });
        curbFallbackUsed = true;
      } else {
        throw err;
      }
    }

    const routes = payload.routes ?? [];
    const wpPickup = payload.waypoints?.[0];
    const wpDropoff = payload.waypoints?.[1];
    if (routes.length === 0 || !wpPickup || !wpDropoff) {
      throw new DomainError("ROUTE_NOT_FOUND", "OSRM не вернул ни одного маршрута", 422);
    }

    return {
      routes: routes.map((r) => {
        const leg = r.legs?.[0];
        const steps: RouteStepItem[] | undefined = params.steps
          ? (leg?.steps ?? []).map((s) => ({
              instruction: formatStepInstruction(s),
              roadName: s.name?.trim() || null,
              maneuverType: s.maneuver?.type ?? "continue",
              modifier: s.maneuver?.modifier ?? null,
              distanceM: Math.round(s.distance),
              durationS: Math.round(s.duration),
              location: {
                lat: round6(s.maneuver?.location?.[1] ?? params.pickup.lat),
                lon: round6(s.maneuver?.location?.[0] ?? params.pickup.lon),
              },
            }))
          : undefined;

        return {
          distanceM: Math.round(r.distance),
          durationS: Math.round(r.duration),
          polyline6: r.geometry,
          summary: leg?.summary?.trim() || "Маршрут по городу",
          ...(steps ? { steps } : {}),
        };
      }),
      pickupSnapped: {
        location: { lat: round6(wpPickup.location[1]), lon: round6(wpPickup.location[0]) },
        distanceM: Math.round(wpPickup.distance),
        roadName: wpPickup.name?.trim() || null,
      },
      dropoffSnapped: {
        location: { lat: round6(wpDropoff.location[1]), lon: round6(wpDropoff.location[0]) },
        distanceM: Math.round(wpDropoff.distance),
        roadName: wpDropoff.name?.trim() || null,
      },
      curbFallbackUsed,
      rawPayload: payload,
    };
  }

  async table(
    sources: readonly LatLon[],
    destinations: readonly LatLon[],
    sourceBearings?: ReadonlyArray<number | null>,
  ): Promise<RawOsrmTableResult> {
    const all = [...sources, ...destinations];
    const coords = all.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
    const url = new URL(`${this.baseUrl}/table/v1/driving/${coords}`);
    url.searchParams.set("sources", sources.map((_, i) => String(i)).join(";"));
    url.searchParams.set("destinations", destinations.map((_, i) => String(sources.length + i)).join(";"));
    url.searchParams.set("annotations", "duration,distance");
    if (sourceBearings && sourceBearings.length === sources.length) {
      const srcPart = sourceBearings.map((b) =>
        typeof b === "number" && Number.isFinite(b) ? `${Math.round(((b % 360) + 360) % 360)},45` : "",
      );
      const dstPart = destinations.map(() => "");
      url.searchParams.set("bearings", [...srcPart, ...dstPart].join(";"));
    }

    const data = await this.fetchOsrmJson<OsrmTablePayload>(url, Math.round(this.timeoutMs * 1.5));
    return {
      durationsS: (data.durations ?? []).map((row) => row.map((v) => (v === null ? null : Math.round(v)))),
      distancesM: (data.distances ?? []).map((row) => row.map((v) => (v === null ? null : Math.round(v)))),
    };
  }

  /**
   * Map matching трека к дорожному графу (HMM + алгоритм Витерби в OSRM `/match`).
   * Длинные треки (> 80 точек) автоматически режутся на перекрывающиеся окна.
   */
  async match(points: readonly MatchTrackPoint[]): Promise<RawOsrmMatchResult> {
    if (points.length < 2) return { segments: [], unmatchedCount: 0 };
    const WINDOW = 80;
    const segments: RawOsrmMatchResult["segments"] = [];
    let unmatchedCount = 0;

    for (let start = 0; start < points.length; start += WINDOW - 5) {
      const slice = points.slice(start, start + WINDOW);
      if (slice.length < 2) break;

      const coords = slice.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
      const timestamps = slice.map((p) => String(Math.round(p.timestampS))).join(";");
      const radiuses = slice.map((p) => String(Math.max(5, Math.min(50, Math.round(p.radiusM ?? 15))))).join(";");

      const url = new URL(`${this.baseUrl}/match/v1/driving/${coords}`);
      url.searchParams.set("timestamps", timestamps);
      url.searchParams.set("radiuses", radiuses);
      url.searchParams.set("gaps", "split");
      url.searchParams.set("tidy", "true");
      url.searchParams.set("overview", "full");
      url.searchParams.set("geometries", "polyline6");
      url.searchParams.set("annotations", "distance");

      try {
        const data = await this.fetchOsrmJson<OsrmMatchPayload>(url, Math.round(this.timeoutMs * 2));
        for (const m of data.matchings ?? []) {
          segments.push({
            polyline6: m.geometry,
            confidence: Math.round(m.confidence * 1000) / 1000,
            distanceM: Math.round(m.distance),
            durationS: Math.round(m.duration),
          });
        }
        for (const tp of data.tracepoints ?? []) {
          if (tp === null) unmatchedCount += 1;
        }
      } catch {
        // Неудачное окно map matching не роняет отдачу сырого/отфильтрованного трека
      }
      if (start + WINDOW >= points.length) break;
    }

    return { segments, unmatchedCount };
  }
}
