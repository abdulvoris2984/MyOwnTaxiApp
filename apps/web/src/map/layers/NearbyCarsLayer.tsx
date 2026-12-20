import type { DriversDensityPayload, DriversNearbyBatch, NearbyCar } from "@taxi/contracts";
import { destinationPoint, h3CellToPolygonRing, lerpAngleDeg } from "@taxi/geo";
import type { GeoJSONSource } from "maplibre-gl";
import { useEffect, useRef } from "react";
import { useRealtime, useRealtimeEvent } from "../../realtime/RealtimeProvider";
import { useMap } from "../MapContext";

const CAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">
  <rect x="14" y="4" width="20" height="40" rx="8" fill="#fff"/>
  <rect x="17" y="12" width="14" height="8" rx="2" fill="#000" fill-opacity="0.35"/>
  <rect x="17" y="30" width="14" height="6" rx="2" fill="#000" fill-opacity="0.25"/>
</svg>`;

const CLASS_COLORS: Record<string, string> = {
  econom: "#f59e0b",
  comfort: "#2563eb",
  business: "#111827",
  xl: "#7c3aed",
};

const CARS_SOURCE = "nearby-cars-src";
const CARS_LAYER = "nearby-cars-layer";
const DENSITY_SOURCE = "drivers-density-src";
const DENSITY_LAYER = "drivers-density-layer";

type AnimatedCar = {
  pid: string;
  vehicleClass: string;
  samples: Array<{ lat: number; lon: number; bearing: number; speedMps: number; ts: number }>;
  display: { lat: number; lon: number; bearing: number };
};

export type CarAnimationMode = "interpolation" | "dead-reckoning";

/**
 * Слой ближайших свободных машин для пассажира (Фаза 6):
 * - подписывается на ячейки H3 r8 видимой области через WS-команду `map.viewport.set`;
 * - хранит точки и анимирует машины ВНЕ React-стейта через requestAnimationFrame (~25 FPS);
 * - поддерживает Entity Interpolation (с задержкой 3,2 с) и Dead Reckoning (экстраполяция до 5 с);
 * - при зуме < 13 рисует гексагоны плотности H3 r7 вместо отдельных машин.
 */
export function NearbyCarsLayer({ animationMode = "interpolation" }: { animationMode?: CarAnimationMode }) {
  const { map, styleVersion } = useMap();
  const rt = useRealtime();
  const carsRef = useRef<Map<string, AnimatedCar>>(new Map());
  const densityRef = useRef<Array<{ h3: string; count: number }>>([]);
  const modeRef = useRef<CarAnimationMode>(animationMode);
  modeRef.current = animationMode;

  const ingestCars = (list: NearbyCar[], replaceAll = false) => {
    const store = carsRef.current;
    if (replaceAll) {
      const keep = new Set(list.map((c) => c.pid));
      for (const pid of store.keys()) {
        if (!keep.has(pid)) store.delete(pid);
      }
    }
    const now = Date.now();
    for (const c of list) {
      const existing = store.get(c.pid);
      const sample = { lat: c.lat, lon: c.lon, bearing: c.bearing, speedMps: c.speedMps ?? 0, ts: now };
      if (!existing) {
        store.set(c.pid, {
          pid: c.pid,
          vehicleClass: c.vehicleClass,
          samples: [sample],
          display: { lat: c.lat, lon: c.lon, bearing: c.bearing },
        });
      } else {
        existing.vehicleClass = c.vehicleClass;
        existing.samples = [...existing.samples.slice(-2), sample];
      }
    }
  };

  useRealtimeEvent("drivers.nearby.snapshot", (payload) => {
    const data = payload as { cars?: NearbyCar[] };
    if (Array.isArray(data?.cars)) ingestCars(data.cars, true);
  });

  useRealtimeEvent("drivers.nearby.batch", (payload) => {
    const data = payload as DriversNearbyBatch;
    if (Array.isArray(data?.updates)) ingestCars(data.updates, false);
    if (Array.isArray(data?.removed)) {
      for (const pid of data.removed) carsRef.current.delete(pid);
    }
  });

  useRealtimeEvent("drivers.density", (payload) => {
    const data = payload as DriversDensityPayload;
    if (Array.isArray(data?.cells)) {
      densityRef.current = data.cells;
      if (map?.getSource(DENSITY_SOURCE)) {
        const fc: GeoJSON.FeatureCollection = {
          type: "FeatureCollection",
          features: data.cells.map((c) => ({
            type: "Feature",
            properties: { count: c.count },
            geometry: { type: "Polygon", coordinates: [h3CellToPolygonRing(c.h3)] },
          })),
        };
        (map.getSource(DENSITY_SOURCE) as GeoJSONSource).setData(fc);
      }
    }
  });

  // Подписка на видимую область карты при moveend (с throttle 500 мс)
  useEffect(() => {
    if (!map || !rt || rt.namespace !== "passenger") return;
    let lastSent = 0;
    let timer: number | null = null;

    const sendViewport = () => {
      const b = map.getBounds();
      const bbox: [number, number, number, number] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
      const zoom = Math.round(map.getZoom() * 10) / 10;
      void rt
        .sendCommand("map.viewport.set", { bbox, zoom }, { maxAttempts: 1, timeoutMs: 3_000 })
        .catch(() => undefined);
    };

    const schedule = () => {
      const now = Date.now();
      if (now - lastSent >= 500) {
        lastSent = now;
        sendViewport();
      } else if (!timer) {
        timer = window.setTimeout(
          () => {
            timer = null;
            lastSent = Date.now();
            sendViewport();
          },
          500 - (now - lastSent),
        );
      }
    };

    schedule();
    map.on("moveend", schedule);
    return () => {
      map.off("moveend", schedule);
      if (timer) window.clearTimeout(timer);
    };
  }, [map, rt]);

  // Источники, слои и цикл анимации ~25 FPS вне React-стейта
  useEffect(() => {
    if (!map || styleVersion === 0) return;
    let cancelled = false;

    const img = new Image(48, 48);
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(CAR_SVG)}`;
    img
      .decode()
      .then(() => {
        if (cancelled) return;
        if (!map.hasImage("nearby-car")) {
          map.addImage("nearby-car", img, { sdf: true, pixelRatio: 2 });
        }
        if (!map.getSource(DENSITY_SOURCE)) {
          map.addSource(DENSITY_SOURCE, {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          });
          map.addLayer({
            id: DENSITY_LAYER,
            type: "fill",
            source: DENSITY_SOURCE,
            maxzoom: 13,
            paint: {
              "fill-color": ["step", ["get", "count"], "#93c5fd", 2, "#3b82f6", 5, "#1d4ed8", 10, "#1e3a8a"],
              "fill-opacity": 0.35,
              "fill-outline-color": "#1d4ed8",
            },
          });
        }
        if (!map.getSource(CARS_SOURCE)) {
          map.addSource(CARS_SOURCE, {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          });
          map.addLayer({
            id: CARS_LAYER,
            type: "symbol",
            source: CARS_SOURCE,
            minzoom: 12.5,
            layout: {
              "icon-image": "nearby-car",
              "icon-size": 0.78,
              "icon-rotate": ["get", "bearing"],
              "icon-rotation-alignment": "map",
              "icon-allow-overlap": true,
              "icon-ignore-placement": true,
            },
            paint: {
              "icon-color": ["get", "color"],
              "icon-halo-color": "#000000",
              "icon-halo-width": 1,
            },
          });
        }
      })
      .catch(() => undefined);

    let rafId = 0;
    let lastRender = 0;

    const tick = (nowPerf: number) => {
      rafId = window.requestAnimationFrame(tick);
      if (nowPerf - lastRender < 40) return; // ≤ 25 FPS
      lastRender = nowPerf;

      const src = map.getSource(CARS_SOURCE) as GeoJSONSource | undefined;
      if (!src) return;

      const nowMs = Date.now();
      const renderTime = nowMs - 3_200; // задержка для entity interpolation
      const features: GeoJSON.Feature[] = [];

      for (const car of carsRef.current.values()) {
        const s = car.samples;
        const latest = s[s.length - 1];
        if (!latest) continue;

        let targetLat = latest.lat;
        let targetLon = latest.lon;
        let targetBearing = latest.bearing;

        if (modeRef.current === "interpolation" && s.length >= 2) {
          const prev = s[s.length - 2];
          if (prev) {
            const span = Math.max(1, latest.ts - prev.ts);
            const t = Math.max(0, Math.min(1, (renderTime - prev.ts) / span));
            targetLat = prev.lat + (latest.lat - prev.lat) * t;
            targetLon = prev.lon + (latest.lon - prev.lon) * t;
            targetBearing = lerpAngleDeg(prev.bearing, latest.bearing, t);
          }
        } else if (modeRef.current === "dead-reckoning") {
          const dtS = Math.min(5, Math.max(0, (nowMs - latest.ts) / 1000));
          if (latest.speedMps > 0.5 && dtS > 0) {
            const extrap = destinationPoint(
              { lat: latest.lat, lon: latest.lon },
              latest.bearing,
              latest.speedMps * dtS,
            );
            targetLat = extrap.lat;
            targetLon = extrap.lon;
          }
        }

        // Плавное дотягивание к целевой точке и поворот по кратчайшей дуге
        car.display.lat += (targetLat - car.display.lat) * 0.25;
        car.display.lon += (targetLon - car.display.lon) * 0.25;
        car.display.bearing = lerpAngleDeg(car.display.bearing, targetBearing, 0.25);

        features.push({
          type: "Feature",
          id: car.pid,
          properties: {
            bearing: Math.round(car.display.bearing),
            color: CLASS_COLORS[car.vehicleClass] ?? "#f59e0b",
          },
          geometry: { type: "Point", coordinates: [car.display.lon, car.display.lat] },
        });
      }

      src.setData({ type: "FeatureCollection", features });
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [map, styleVersion]);

  return null;
}
