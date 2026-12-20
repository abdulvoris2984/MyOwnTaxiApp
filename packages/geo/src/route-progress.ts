import { initialBearing } from "./bearing";
import type { GeoPoint } from "./distance";
import { fromLocalMeters, toLocalMeters } from "./local-projection";

export type PreparedRouteIndex = {
  points: GeoPoint[];
  origin: GeoPoint;
  xs: number[];
  ys: number[];
  cumM: number[];
  segLensM: number[];
  segBearingsDeg: number[];
  totalM: number;
};

export type RouteProjectionResult = {
  segmentIdx: number;
  t: number;
  alongTrackM: number;
  remainingM: number;
  crossTrackM: number;
  nearestPoint: GeoPoint;
  segmentBearingDeg: number;
};

/**
 * Предрасчёт маршрута в локальных метрах ENU:
 * ускоряет многократную проекцию GPS-точек на ломаную за O(windowSize).
 */
export function prepareRouteIndex(points: readonly GeoPoint[]): PreparedRouteIndex {
  if (points.length === 0) {
    throw new Error("Маршрут должен содержать хотя бы 1 точку");
  }
  const origin = points[0] as GeoPoint;
  const xs: number[] = [];
  const ys: number[] = [];
  const cumM: number[] = [0];
  const segLensM: number[] = [];
  const segBearingsDeg: number[] = [];

  for (let i = 0; i < points.length; i++) {
    const pt = points[i] as GeoPoint;
    const enu = toLocalMeters(pt, origin);
    xs.push(enu.x);
    ys.push(enu.y);
    if (i > 0) {
      const dx = enu.x - (xs[i - 1] ?? 0);
      const dy = enu.y - (ys[i - 1] ?? 0);
      const len = Math.hypot(dx, dy);
      segLensM.push(len);
      cumM.push((cumM[i - 1] ?? 0) + len);
      segBearingsDeg.push(initialBearing(points[i - 1] as GeoPoint, pt));
    }
  }

  return {
    points: [...points],
    origin,
    xs,
    ys,
    cumM,
    segLensM,
    segBearingsDeg,
    totalM: cumM[cumM.length - 1] ?? 0,
  };
}

function projectInRange(
  point: GeoPoint,
  route: PreparedRouteIndex,
  startSeg: number,
  endSeg: number,
): RouteProjectionResult {
  const segCount = route.segLensM.length;
  if (segCount === 0) {
    const p0 = route.points[0] as GeoPoint;
    const pEnu = toLocalMeters(point, route.origin);
    return {
      segmentIdx: 0,
      t: 0,
      alongTrackM: 0,
      remainingM: 0,
      crossTrackM: Math.hypot(pEnu.x, pEnu.y),
      nearestPoint: p0,
      segmentBearingDeg: 0,
    };
  }

  const from = Math.max(0, Math.min(segCount - 1, startSeg));
  const to = Math.max(from, Math.min(segCount - 1, endSeg));
  const p = toLocalMeters(point, route.origin);

  let bestSeg = from;
  let bestT = 0;
  let bestDistSq = Number.POSITIVE_INFINITY;
  let bestQx = route.xs[from] ?? 0;
  let bestQy = route.ys[from] ?? 0;

  for (let i = from; i <= to; i++) {
    const ax = route.xs[i] ?? 0;
    const ay = route.ys[i] ?? 0;
    const bx = route.xs[i + 1] ?? ax;
    const by = route.ys[i + 1] ?? ay;
    const vx = bx - ax;
    const vy = by - ay;
    const lenSq = vx * vx + vy * vy;

    let t = 0;
    if (lenSq > 1e-9) {
      t = ((p.x - ax) * vx + (p.y - ay) * vy) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }

    const qx = ax + t * vx;
    const qy = ay + t * vy;
    const dx = p.x - qx;
    const dy = p.y - qy;
    const distSq = dx * dx + dy * dy;

    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestSeg = i;
      bestT = t;
      bestQx = qx;
      bestQy = qy;
    }
  }

  const alongTrackM = (route.cumM[bestSeg] ?? 0) + bestT * (route.segLensM[bestSeg] ?? 0);
  const remainingM = Math.max(0, route.totalM - alongTrackM);
  const nearestPoint = fromLocalMeters({ x: bestQx, y: bestQy }, route.origin);

  return {
    segmentIdx: bestSeg,
    t: bestT,
    alongTrackM,
    remainingM,
    crossTrackM: Math.sqrt(bestDistSq),
    nearestPoint,
    segmentBearingDeg: route.segBearingsDeg[bestSeg] ?? 0,
  };
}

/**
 * Проекция точки на ломаную в окне `[fromIdx .. fromIdx + windowSize]` (§9.1-B).
 * Если в окне отклонение > `expandThresholdM` (80 м), расширяем поиск на всю линию.
 */
export function projectOntoPolyline(
  point: GeoPoint,
  route: PreparedRouteIndex,
  fromIdx = 0,
  windowSize = 30,
  expandThresholdM = 80,
): RouteProjectionResult {
  const local = projectInRange(point, route, Math.max(0, fromIdx - 2), fromIdx + windowSize);
  if (local.crossTrackM <= expandThresholdM || route.segLensM.length <= windowSize) {
    return local;
  }
  const global = projectInRange(point, route, 0, route.segLensM.length - 1);
  return global.crossTrackM + 10 < local.crossTrackM ? global : local;
}

/** Минимальная угловая разница в градусах [0..180] между двумя азимутами. */
export function angularDiffDeg(a: number, b: number): number {
  return Math.abs(((((a - b) % 360) + 540) % 360) - 180);
}
