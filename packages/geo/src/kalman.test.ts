import { describe, expect, it } from "vitest";
import {
  destinationPoint,
  fromLocalMeters,
  GpsKalmanFilter,
  haversineMeters,
  lerpAngleDeg,
  shortestAngleDeltaDeg,
  toLocalMeters,
} from "./index";

describe("Локальная проекция ENU, углы и dead reckoning (Фаза 6)", () => {
  it("перевод координат Ташкента в метры и обратно сохраняет точность < 0.01 м", () => {
    const origin = { lat: 41.3111, lon: 69.2797 };
    const target = { lat: 41.3266, lon: 69.2367 };
    const local = toLocalMeters(target, origin);
    const back = fromLocalMeters(local, origin);
    expect(haversineMeters(target, back)).toBeLessThan(0.01);
  });

  it("поворот по кратчайшей дуге: 350° → 10° поворачивает на +20°, а не на -340°", () => {
    expect(shortestAngleDeltaDeg(350, 10)).toBe(20);
    expect(shortestAngleDeltaDeg(10, 350)).toBe(-20);
    expect(lerpAngleDeg(350, 10, 0.5)).toBe(0);
    expect(lerpAngleDeg(10, 350, 0.5)).toBe(0);
  });

  it("destinationPoint перемещает точку на заданное расстояние по азимуту", () => {
    const start = { lat: 41.3111, lon: 69.2797 };
    const moved = destinationPoint(start, 90, 1_000);
    expect(Math.abs(haversineMeters(start, moved) - 1_000)).toBeLessThan(2);
    expect(moved.lon).toBeGreaterThan(start.lon);
  });
});

describe("2D-фильтр Калмана (Фаза 6)", () => {
  it("заметно снижает среднюю ошибку на зашумлённом прямолинейном треке", () => {
    const origin = { lat: 41.3111, lon: 69.2797 };
    const filter = new GpsKalmanFilter({ processAccelSigmaMps2: 1.5 });
    // Детерминированный псевдошум ±18 м
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };
    const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-9, rand()))) * Math.cos(2 * Math.PI * rand());

    let rawErrSum = 0;
    let filteredErrSum = 0;
    const steps = 60;
    const dtS = 2;
    const speedMps = 12; // ~43 км/ч на север

    for (let i = 0; i < steps; i++) {
      const truePos = fromLocalMeters({ x: 0, y: i * dtS * speedMps }, origin);
      const noisyLocal = {
        x: gauss() * 15,
        y: i * dtS * speedMps + gauss() * 15,
      };
      const noisyPos = fromLocalMeters(noisyLocal, origin);
      const est = filter.update({
        lat: noisyPos.lat,
        lon: noisyPos.lon,
        accuracyM: 15,
        timestampMs: 1_700_000_000_000 + i * dtS * 1_000,
      });

      if (i >= 5) {
        rawErrSum += haversineMeters(truePos, noisyPos);
        filteredErrSum += haversineMeters(truePos, est);
      }
    }

    const avgRaw = rawErrSum / (steps - 5);
    const avgFiltered = filteredErrSum / (steps - 5);
    expect(avgRaw).toBeGreaterThan(12);
    expect(avgFiltered).toBeLessThan(avgRaw * 0.65);
  });
});
