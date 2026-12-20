import type { GeoPoint } from "./distance";
import { fromLocalMeters, toLocalMeters } from "./local-projection";

export type KalmanEstimate = {
  lat: number;
  lon: number;
  speedMps: number;
  headingDeg: number | null;
};

/**
 * Одномерная ось [pos, vel] 2D-фильтра Калмана с моделью постоянной скорости (раздельные оси X и Y,
 * поскольку шум GPS изотропен по East/North, матрица 4×4 распадается на два независимых блока 2×2).
 *
 * Параметр processAccelSigma (√Q): насколько резко машина может ускоряться/поворачивать (м/с²).
 * Больше Q → быстрее реакция на повороты, но слабее сглаживание шума.
 */
class AxisKalman {
  pos: number;
  vel: number;
  p00: number;
  p01: number;
  p10: number;
  p11: number;

  constructor(initialPos: number, initialVar: number) {
    this.pos = initialPos;
    this.vel = 0;
    this.p00 = initialVar;
    this.p01 = 0;
    this.p10 = 0;
    this.p11 = 25; // начальная неопределённость скорости (~5 м/с)
  }

  predict(dt: number, accelVar: number): void {
    // x = F * x
    this.pos += this.vel * dt;

    // P = F * P * F^T + Q
    const dt2 = dt * dt;
    const dt3 = dt2 * dt;
    const dt4 = dt2 * dt2;

    const p00 = this.p00 + dt * (this.p10 + this.p01) + dt2 * this.p11 + 0.25 * dt4 * accelVar;
    const p01 = this.p01 + dt * this.p11 + 0.5 * dt3 * accelVar;
    const p10 = this.p10 + dt * this.p11 + 0.5 * dt3 * accelVar;
    const p11 = this.p11 + dt2 * accelVar;

    this.p00 = p00;
    this.p01 = p01;
    this.p10 = p10;
    this.p11 = p11;
  }

  update(measuredPos: number, measVar: number): void {
    // Инновация y = z - H*x, S = P00 + R
    const y = measuredPos - this.pos;
    const s = this.p00 + measVar;
    const k0 = this.p00 / s;
    const k1 = this.p10 / s;

    this.pos += k0 * y;
    this.vel += k1 * y;

    const newP00 = (1 - k0) * this.p00;
    const newP01 = (1 - k0) * this.p01;
    const newP10 = this.p10 - k1 * this.p00;
    const newP11 = this.p11 - k1 * this.p01;

    this.p00 = newP00;
    this.p01 = newP01;
    this.p10 = newP10;
    this.p11 = newP11;
  }
}

/**
 * 2D-фильтр Калмана в локальных метрах (East/North) вокруг опорной точки города.
 * Принимает GPS-измерения с радиусом точности accuracyM и временем timestampMs.
 */
export class GpsKalmanFilter {
  private origin: GeoPoint | null = null;
  private xAxis: AxisKalman | null = null;
  private yAxis: AxisKalman | null = null;
  private lastTsMs: number | null = null;
  private readonly accelVar: number;

  constructor(opts: { processAccelSigmaMps2?: number } = {}) {
    const sigma = opts.processAccelSigmaMps2 ?? 2.0;
    this.accelVar = sigma * sigma;
  }

  reset(): void {
    this.origin = null;
    this.xAxis = null;
    this.yAxis = null;
    this.lastTsMs = null;
  }

  update(sample: { lat: number; lon: number; accuracyM: number; timestampMs: number }): KalmanEstimate {
    const acc = Math.max(3, Math.min(200, sample.accuracyM));
    const measVar = acc * acc;

    if (!this.origin || !this.xAxis || !this.yAxis || this.lastTsMs === null) {
      this.origin = { lat: sample.lat, lon: sample.lon };
      this.xAxis = new AxisKalman(0, measVar);
      this.yAxis = new AxisKalman(0, measVar);
      this.lastTsMs = sample.timestampMs;
      return { lat: sample.lat, lon: sample.lon, speedMps: 0, headingDeg: null };
    }

    const dt = (sample.timestampMs - this.lastTsMs) / 1000;
    // Большая пауза (> 60 с) — переинициализируем фильтр, чтобы не предсказывать в никуда
    if (dt > 60) {
      this.origin = { lat: sample.lat, lon: sample.lon };
      this.xAxis = new AxisKalman(0, measVar);
      this.yAxis = new AxisKalman(0, measVar);
      this.lastTsMs = sample.timestampMs;
      return { lat: sample.lat, lon: sample.lon, speedMps: 0, headingDeg: null };
    }

    const clampedDt = Math.max(0.05, dt);
    const local = toLocalMeters({ lat: sample.lat, lon: sample.lon }, this.origin);
    this.xAxis.predict(clampedDt, this.accelVar);
    this.yAxis.predict(clampedDt, this.accelVar);
    this.xAxis.update(local.x, measVar);
    this.yAxis.update(local.y, measVar);
    this.lastTsMs = sample.timestampMs;

    const geo = fromLocalMeters({ x: this.xAxis.pos, y: this.yAxis.pos }, this.origin);
    const vx = this.xAxis.vel;
    const vy = this.yAxis.vel;
    const speedMps = Math.hypot(vx, vy);
    const headingDeg = speedMps > 0.8 ? (Math.atan2(vx, vy) * (180 / Math.PI) + 360) % 360 : null;

    return {
      lat: geo.lat,
      lon: geo.lon,
      speedMps,
      headingDeg,
    };
  }
}
