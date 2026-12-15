import mapboxPolyline from "@mapbox/polyline";
import { describe, expect, it } from "vitest";
import {
  computeRouteBbox,
  decodePolyline,
  decodePolylineToGeoJson,
  encodePolyline,
  type GeoPoint,
  initialBearing,
} from "./index";

describe("Encoded Polyline (ручная реализация vs @mapbox/polyline)", () => {
  it("совпадает с классическим примером из спецификации Google при precision = 5", () => {
    const sample: GeoPoint[] = [
      { lat: 38.5, lon: -120.2 },
      { lat: 40.7, lon: -120.95 },
      { lat: 43.252, lon: -126.453 },
    ];
    const encoded = encodePolyline(sample, 5);
    expect(encoded).toBe("_p~iF~ps|U_ulLnnqC_mqNvxq`@");
    expect(decodePolyline(encoded, 5)).toEqual(sample);
  });

  it("сходится символ-в-символ с @mapbox/polyline на 100 случайных маршрутах по Ташкенту (polyline6)", () => {
    // Детерминированный LCG, чтобы тест никогда не «мигал»
    let seed = 42_2026;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };

    for (let routeIdx = 0; routeIdx < 100; routeIdx++) {
      const len = 5 + Math.floor(nextRand() * 25);
      const points: GeoPoint[] = [];
      let lat = 41.2 + nextRand() * 0.2;
      let lon = 69.13 + nextRand() * 0.28;

      for (let i = 0; i < len; i++) {
        lat += (nextRand() - 0.5) * 0.015;
        lon += (nextRand() - 0.5) * 0.015;
        points.push({
          lat: Math.round(lat * 1e6) / 1e6,
          lon: Math.round(lon * 1e6) / 1e6,
        });
      }

      const ourEncoded = encodePolyline(points, 6);
      // @mapbox/polyline принимает массив пар [lat, lng]
      const refEncoded = mapboxPolyline.encode(
        points.map((p) => [p.lat, p.lon]),
        6,
      );
      expect(ourEncoded).toBe(refEncoded);

      const ourDecoded = decodePolyline(ourEncoded, 6);
      expect(ourDecoded).toEqual(points);

      // В GeoJSON порядок обратный: [lon, lat]
      const geoJsonCoords = decodePolylineToGeoJson(ourEncoded, 6);
      expect(geoJsonCoords[0]).toEqual([points[0]?.lon, points[0]?.lat]);
    }
  });

  it("показывает типовой баг несовпадения точности: закодировали polyline6, раскодировали как 5 → масштаб ×10!", () => {
    const tashkent = [{ lat: 41.3111, lon: 69.2797 }];
    const p6 = encodePolyline(tashkent, 6);
    const wrongDecoded = decodePolyline(p6, 5);
    // Вместо 41.31° получаем 413.11° — маршрут улетает в космос!
    expect(wrongDecoded[0]?.lat).toBeCloseTo(413.111, 3);
  });

  it("computeRouteBbox считает [minLon, minLat, maxLon, maxLat]", () => {
    expect(computeRouteBbox([])).toBeNull();
    expect(
      computeRouteBbox([
        { lat: 41.3111, lon: 69.2797 },
        { lat: 41.3266, lon: 69.2367 },
      ]),
    ).toEqual([69.2367, 41.3111, 69.2797, 41.3266]);
  });
});

describe("initialBearing (начальный азимут)", () => {
  const origin = { lat: 41.3111, lon: 69.2797 };

  it("даёт 0° на север, ~90° на восток, 180° на юг и ~270° на запад", () => {
    expect(initialBearing(origin, origin)).toBe(0);
    expect(initialBearing(origin, { lat: 41.4, lon: 69.2797 })).toBeCloseTo(0, 2);
    expect(initialBearing(origin, { lat: 41.3111, lon: 69.4 })).toBeCloseTo(90, 0);
    expect(initialBearing(origin, { lat: 41.2, lon: 69.2797 })).toBeCloseTo(180, 2);
    expect(initialBearing(origin, { lat: 41.3111, lon: 69.1 })).toBeCloseTo(270, 0);
  });

  it("Ташкент → Самарканд указывает на юго-запад (~226°)", () => {
    const samarkand = { lat: 39.6542, lon: 66.9597 };
    const b = initialBearing(origin, samarkand);
    expect(b).toBeGreaterThan(220);
    expect(b).toBeLessThan(235);
  });
});
