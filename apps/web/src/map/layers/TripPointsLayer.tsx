import { distanceMeters } from "@taxi/geo";
import { LngLatBounds, type Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useMemo } from "react";
import type { DraftPoint } from "../../stores/trip-draft";
import { useMap } from "../MapContext";
import { type LayerDef, useGeoJsonLayer } from "../useGeoJsonLayer";

/**
 * Берём первый реально подключённый шрифт текущего стиля карты:
 * в режиме pmtiles это ["Noto Sans Medium"], а в OpenFreeMap — его собственный fontstack.
 * Если зашить массив из трёх шрифтов, MapLibre склеит их через запятую в URL глифов и получит 404 от nginx.
 */
function detectStyleFontStack(map: MapLibreMap | null): string[] {
  if (!map) return ["Noto Sans Medium"];
  try {
    for (const layer of map.getStyle()?.layers ?? []) {
      if (layer.type !== "symbol") continue;
      const font = (layer.layout as Record<string, unknown> | undefined)?.["text-font"];
      if (Array.isArray(font) && font.length > 0 && font.every((f) => typeof f === "string")) {
        return font as string[];
      }
    }
  } catch {
    // стиль ещё в процессе переключения
  }
  return ["Noto Sans Medium"];
}

/**
 * Рисует маркеры A (Откуда) и B (Куда) на карте через GeoJSON-источник (не DOM-маркеры, ADR 0007).
 * Когда выбраны обе точки в обычном режиме — плавно вписывает их в видимую область (fitBounds с учётом bottom sheet).
 */
export function TripPointsLayer({
  pickup,
  dropoff,
  fitWhenBoth = true,
}: {
  pickup: DraftPoint | null;
  dropoff: DraftPoint | null;
  fitWhenBoth?: boolean;
}) {
  const { map, styleVersion } = useMap();

  // biome-ignore lint/correctness/useExhaustiveDependencies: перечитываем шрифт после каждой смены стиля карты
  const layers = useMemo<LayerDef[]>(() => {
    const textFont = detectStyleFontStack(map);
    return [
      {
        id: "trip-points-halo",
        type: "circle",
        paint: {
          "circle-radius": 15,
          "circle-color": ["match", ["get", "kind"], "A", "#ffcc00", "#1f9d55"],
          "circle-stroke-width": 3,
          "circle-stroke-color": "#17171a",
        },
      },
      {
        id: "trip-points-label",
        type: "symbol",
        layout: {
          "text-field": ["get", "kind"],
          "text-font": textFont,
          "text-size": 13,
          "text-allow-overlap": true,
          "text-ignore-placement": true,
        },
        paint: {
          "text-color": ["match", ["get", "kind"], "A", "#17171a", "#ffffff"],
        },
      },
    ];
  }, [map, styleVersion]);

  const data = useMemo<GeoJSON.FeatureCollection>(() => {
    const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
    if (pickup) {
      features.push({
        type: "Feature",
        properties: { kind: "A", title: pickup.title },
        geometry: { type: "Point", coordinates: [pickup.location.lon, pickup.location.lat] },
      });
    }
    if (dropoff) {
      features.push({
        type: "Feature",
        properties: { kind: "B", title: dropoff.title },
        geometry: { type: "Point", coordinates: [dropoff.location.lon, dropoff.location.lat] },
      });
    }
    return { type: "FeatureCollection", features };
  }, [pickup, dropoff]);

  useGeoJsonLayer("trip-points", data, layers);

  const pLat = pickup?.location.lat;
  const pLon = pickup?.location.lon;
  const dLat = dropoff?.location.lat;
  const dLon = dropoff?.location.lon;

  useEffect(() => {
    if (!map || !fitWhenBoth || pLat === undefined || pLon === undefined || dLat === undefined || dLon === undefined) {
      return;
    }
    if (distanceMeters({ lat: pLat, lon: pLon }, { lat: dLat, lon: dLon }) < 5) {
      map.easeTo({ center: [pLon, pLat], zoom: 16, duration: 450 });
      return;
    }
    const bounds = new LngLatBounds([pLon, pLat], [pLon, pLat]);
    bounds.extend([dLon, dLat]);
    // map.setPadding уже учитывает высоту нижней панели, добавляем небольшой внутренний отступ по краям
    map.fitBounds(bounds, {
      padding: { top: 64, left: 48, right: 48, bottom: 48 },
      maxZoom: 16,
      duration: 500,
    });
  }, [map, fitWhenBoth, pLat, pLon, dLat, dLon]);

  return null;
}
