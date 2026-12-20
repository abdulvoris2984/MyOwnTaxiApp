import { decodePolyline, type GeoPoint, haversineMeters, initialBearing, isPointInMultiPolygon } from "@taxi/geo";
import type { SeededRng } from "./prng";

export type RoutePointState = {
  lat: number;
  lon: number;
  bearingDeg: number;
  speedMps: number;
  distanceAlongM: number;
  totalDistanceM: number;
  done: boolean;
};

/**
 * Ведение машинки вдоль полилинии маршрута OSRM (polyline6):
 * хранит накопленные расстояния вершин и за O(log N) находит текущую позицию и азимут на расстоянии s.
 */
export class RouteFollower {
  private readonly points: GeoPoint[];
  private readonly cumDistM: number[];
  private readonly totalM: number;
  private distanceM = 0;

  constructor(points: GeoPoint[]) {
    if (points.length < 2) {
      throw new Error("Маршрут должен содержать минимум 2 вершины");
    }
    this.points = points;
    this.cumDistM = [0];
    let acc = 0;
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const curr = points[i];
      if (prev && curr) acc += haversineMeters(prev, curr);
      this.cumDistM.push(acc);
    }
    this.totalM = acc;
  }

  static fromPolyline6(polyline6: string): RouteFollower {
    const decoded = decodePolyline(polyline6, 6);
    if (decoded.length < 2) {
      throw new Error("Пустая полилиния маршрута");
    }
    return new RouteFollower(decoded);
  }

  get totalDistanceM(): number {
    return this.totalM;
  }

  advance(dtSeconds: number, speedMps: number): RoutePointState {
    const safeSpeed = Math.max(0, speedMps);
    this.distanceM = Math.min(this.totalM, this.distanceM + safeSpeed * Math.max(0, dtSeconds));
    return this.sampleAt(this.distanceM, safeSpeed);
  }

  sampleAt(s: number, speedMps: number): RoutePointState {
    const clamped = Math.max(0, Math.min(this.totalM, s));
    const done = clamped >= this.totalM - 0.1;

    // Бинарный поиск отрезка [lo, lo + 1]
    let lo = 0;
    let hi = this.cumDistM.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if ((this.cumDistM[mid] ?? 0) <= clamped) lo = mid;
      else hi = mid;
    }

    const p0 = this.points[lo] ?? this.points[0] ?? { lat: 0, lon: 0 };
    const p1 = this.points[Math.min(this.points.length - 1, lo + 1)] ?? p0;
    const segStart = this.cumDistM[lo] ?? 0;
    const segEnd = this.cumDistM[Math.min(this.cumDistM.length - 1, lo + 1)] ?? segStart;
    const segLen = Math.max(1e-6, segEnd - segStart);
    const t = Math.max(0, Math.min(1, (clamped - segStart) / segLen));

    const lat = p0.lat + (p1.lat - p0.lat) * t;
    const lon = p0.lon + (p1.lon - p0.lon) * t;
    const bearingDeg = initialBearing(p0, p1);

    return {
      lat,
      lon,
      bearingDeg,
      speedMps: done ? 0 : speedMps,
      distanceAlongM: clamped,
      totalDistanceM: this.totalM,
      done,
    };
  }
}

export type GpsNoiseConfig = {
  /** СКО нормального шума GPS в метрах (типично 5–15 м). */
  sigmaM: number;
  /** Вероятность редкого выброса на 200–450 м (например, 0.01 = 1%). */
  outlierProb: number;
  /** Вероятность пропуска точки (например, 0.02 = 2%). */
  dropoutProb: number;
};

export type NoisyGpsSample = {
  lat: number;
  lon: number;
  accuracyM: number;
  isOutlier: boolean;
};

/** Инъекция реалистичного шума GPS: гауссовский шум + редкие выбросы + пропуски. */
export function applyGpsNoise(truePoint: GeoPoint, cfg: GpsNoiseConfig, rng: SeededRng): NoisyGpsSample | null {
  if (cfg.dropoutProb > 0 && rng.next() < cfg.dropoutProb) return null;

  let dx = 0;
  let dy = 0;
  let isOutlier = false;
  let accuracyM = Math.max(4, cfg.sigmaM * rng.range(0.8, 1.35));

  if (cfg.outlierProb > 0 && rng.next() < cfg.outlierProb) {
    isOutlier = true;
    const angle = rng.range(0, Math.PI * 2);
    const dist = rng.range(200, 450);
    dx = Math.cos(angle) * dist;
    dy = Math.sin(angle) * dist;
    accuracyM = Math.max(accuracyM, rng.range(15, 35));
  } else if (cfg.sigmaM > 0) {
    dx = rng.nextGaussian() * cfg.sigmaM;
    dy = rng.nextGaussian() * cfg.sigmaM;
  }

  const cosLat = Math.max(0.1, Math.cos((truePoint.lat * Math.PI) / 180));
  return {
    lat: truePoint.lat + dy / 111_320,
    lon: truePoint.lon + dx / (111_320 * cosLat),
    accuracyM: Math.round(accuracyM * 10) / 10,
    isOutlier,
  };
}

/**
 * Выбор случайной точки внутри полигона зоны обслуживания (rejection sampling по bbox).
 * Используется ботами-водителями для выбора следующей случайной цели в Ташкенте.
 */
export function randomPointInMultiPolygon(
  coordinates: [number, number][][][],
  bbox: [number, number, number, number],
  rng: SeededRng,
  maxTries = 100,
): GeoPoint {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  for (let i = 0; i < maxTries; i++) {
    const candidate = {
      lat: rng.range(minLat, maxLat),
      lon: rng.range(minLon, maxLon),
    };
    if (isPointInMultiPolygon(candidate, coordinates)) {
      return candidate;
    }
  }
  return {
    lat: (minLat + maxLat) / 2,
    lon: (minLon + maxLon) / 2,
  };
}
