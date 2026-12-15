import type { CreateQuotesResponse, LatLon } from "@taxi/contracts";
import { decodePolylineToGeoJson, distanceMeters } from "@taxi/geo";
import { LngLatBounds, type MapLayerMouseEvent } from "maplibre-gl";
import { useEffect, useMemo, useState } from "react";
import { useMap } from "../MapContext";
import { type LayerDef, useGeoJsonLayer } from "../useGeoJsonLayer";

const ALT_LAYERS: LayerDef[] = [
  {
    id: "route-alt-hit",
    type: "line",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#000000", "line-width": 20, "line-opacity": 0.01 },
  },
  {
    id: "route-alt-casing",
    type: "line",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#2b2b33", "line-width": 8, "line-opacity": 0.55 },
  },
  {
    id: "route-alt-line",
    type: "line",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#9a9aa8", "line-width": 5, "line-opacity": 0.85 },
  },
];

const MAIN_SOLID_LAYERS: LayerDef[] = [
  {
    id: "route-main-casing",
    type: "line",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#17171a", "line-width": 10 },
  },
  {
    id: "route-main-line",
    type: "line",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#ffcc00", "line-width": 6 },
  },
];

const MAIN_APPROX_LAYERS: LayerDef[] = [
  {
    id: "route-approx-line",
    type: "line",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#ffb02e", "line-width": 4, "line-dasharray": [2, 2] },
  },
];

const SNAP_WALK_LAYERS: LayerDef[] = [
  {
    id: "route-snap-walk",
    type: "line",
    paint: { "line-color": "#2f7cf6", "line-width": 2.5, "line-dasharray": [2, 2] },
  },
  {
    id: "route-snap-curb",
    type: "circle",
    paint: {
      "circle-radius": 5,
      "circle-color": "#ffffff",
      "circle-stroke-width": 2.5,
      "circle-stroke-color": "#2f7cf6",
    },
  },
];

type RouteInfo = CreateQuotesResponse["route"];

/**
 * Слой дорожного маршрута на MapLibre (ADR 0007):
 * - вставляется СТРОГО под подписи улиц (`belowLabels: true`), чтобы названия проспектов читались поверх линии;
 * - декодирует `polyline6` внутри мемоизированного слоя (в React-сторе хранится только компактная строка);
 * - альтернативы серые и кликабельные; основной маршрут плавно «прорисовывается» за ~300 мс;
 * - если привязанная точка подачи/высадки дальше 20 м от точки пользователя — рисует пунктир «Машина подъедет сюда».
 */
export function RouteLayer({
  route,
  approximate,
  userPickup,
  userDropoff,
  fitToRoute = true,
  onSelectAlternative,
}: {
  route: RouteInfo | null;
  approximate: boolean;
  userPickup: LatLon | null;
  userDropoff: LatLon | null;
  fitToRoute?: boolean;
  onSelectAlternative?: (routeId: string) => void;
}) {
  const { map, styleVersion } = useMap();

  const mainCoords = useMemo<[number, number][]>(() => {
    if (!route?.polyline6) return [];
    try {
      return decodePolylineToGeoJson(route.polyline6, 6);
    } catch {
      return [];
    }
  }, [route?.polyline6]);

  // Плавная анимация прорисовки активного маршрута через requestAnimationFrame (~300 мс)
  const [drawProgress, setDrawProgress] = useState(1);

  // biome-ignore lint/correctness/useExhaustiveDependencies: анимация перезапускается при смене строки полилинии
  useEffect(() => {
    if (mainCoords.length < 3 || approximate) {
      setDrawProgress(1);
      return;
    }
    let raf = 0;
    const started = performance.now();
    const durationMs = 300;
    setDrawProgress(0.08);

    const step = (now: number) => {
      const p = Math.min(1, (now - started) / durationMs);
      setDrawProgress(p);
      if (p < 1) {
        raf = requestAnimationFrame(step);
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [route?.polyline6, approximate, mainCoords.length]);

  const mainGeoJson = useMemo<GeoJSON.FeatureCollection>(() => {
    if (mainCoords.length < 2) return { type: "FeatureCollection", features: [] };
    const visibleCount =
      drawProgress >= 1 ? mainCoords.length : Math.max(2, Math.ceil(mainCoords.length * drawProgress));
    return {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates: mainCoords.slice(0, visibleCount) },
        },
      ],
    };
  }, [mainCoords, drawProgress]);

  const altGeoJson = useMemo<GeoJSON.FeatureCollection>(() => {
    if (!route || approximate) return { type: "FeatureCollection", features: [] };
    const features: GeoJSON.Feature<GeoJSON.LineString>[] = [];
    for (const alt of route.alternatives) {
      if (alt.id === route.selectedRouteId) continue;
      try {
        const coords = decodePolylineToGeoJson(alt.polyline6, 6);
        if (coords.length >= 2) {
          features.push({
            type: "Feature",
            properties: { routeId: alt.id },
            geometry: { type: "LineString", coordinates: coords },
          });
        }
      } catch {
        // пропускаем повреждённую геометрию
      }
    }
    return { type: "FeatureCollection", features };
  }, [route, approximate]);

  const snapWalkGeoJson = useMemo<GeoJSON.FeatureCollection>(() => {
    if (!route || approximate) return { type: "FeatureCollection", features: [] };
    const features: GeoJSON.Feature[] = [];

    if (userPickup) {
      const snapped = { lat: route.snapped.pickup.lat, lon: route.snapped.pickup.lon };
      if (distanceMeters(userPickup, snapped) > 20) {
        features.push({
          type: "Feature",
          properties: { kind: "walk" },
          geometry: {
            type: "LineString",
            coordinates: [
              [userPickup.lon, userPickup.lat],
              [snapped.lon, snapped.lat],
            ],
          },
        });
        features.push({
          type: "Feature",
          properties: { kind: "curb", label: "Машина подъедет сюда" },
          geometry: { type: "Point", coordinates: [snapped.lon, snapped.lat] },
        });
      }
    }

    if (userDropoff) {
      const snapped = { lat: route.snapped.dropoff.lat, lon: route.snapped.dropoff.lon };
      if (distanceMeters(userDropoff, snapped) > 20) {
        features.push({
          type: "Feature",
          properties: { kind: "walk" },
          geometry: {
            type: "LineString",
            coordinates: [
              [userDropoff.lon, userDropoff.lat],
              [snapped.lon, snapped.lat],
            ],
          },
        });
      }
    }

    return { type: "FeatureCollection", features };
  }, [route, approximate, userPickup, userDropoff]);

  // Альтернативы лежат ниже основного маршрута, и оба — ниже подписей улиц (belowLabels: true)
  useGeoJsonLayer("route-alternatives", altGeoJson, ALT_LAYERS, { belowLabels: true });
  useGeoJsonLayer("route-main-solid", approximate ? null : mainGeoJson, MAIN_SOLID_LAYERS, { belowLabels: true });
  useGeoJsonLayer("route-main-approx", approximate ? mainGeoJson : null, MAIN_APPROX_LAYERS, { belowLabels: true });
  useGeoJsonLayer("route-snap-connectors", snapWalkGeoJson, SNAP_WALK_LAYERS, { belowLabels: true });

  // Клик по серой альтернативной линии переключает выбранный маршрут и перезапрашивает котировки
  useEffect(() => {
    if (!map || styleVersion === 0 || !onSelectAlternative) return;

    const handleClick = (e: MapLayerMouseEvent) => {
      const routeId = e.features?.[0]?.properties?.routeId;
      if (typeof routeId === "string") {
        onSelectAlternative(routeId);
      }
    };
    const handleEnter = () => {
      map.getCanvas().style.cursor = "pointer";
    };
    const handleLeave = () => {
      map.getCanvas().style.cursor = "";
    };

    map.on("click", "route-alt-hit", handleClick);
    map.on("mouseenter", "route-alt-hit", handleEnter);
    map.on("mouseleave", "route-alt-hit", handleLeave);

    return () => {
      try {
        map.off("click", "route-alt-hit", handleClick);
        map.off("mouseenter", "route-alt-hit", handleEnter);
        map.off("mouseleave", "route-alt-hit", handleLeave);
      } catch {
        // карта уже размонтирована
      }
    };
  }, [map, styleVersion, onSelectAlternative]);

  const bboxKey = route ? route.bbox.join(",") : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: подгоняем камеру только при смене bbox маршрута
  useEffect(() => {
    if (!map || !fitToRoute || !route) return;
    const [minLon, minLat, maxLon, maxLat] = route.bbox;
    if (Math.abs(maxLon - minLon) < 0.0001 && Math.abs(maxLat - minLat) < 0.0001) return;

    const bounds = new LngLatBounds([minLon, minLat], [maxLon, maxLat]);
    map.fitBounds(bounds, {
      padding: { top: 56, left: 44, right: 44, bottom: 44 },
      maxZoom: 16,
      duration: 500,
    });
  }, [map, fitToRoute, bboxKey]);

  return null;
}
