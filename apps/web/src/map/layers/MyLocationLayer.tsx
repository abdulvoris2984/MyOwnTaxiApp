import circle from "@turf/circle";
import { useMemo } from "react";
import { useMapStore } from "../../stores/map";
import { type LayerDef, useGeoJsonLayer } from "../useGeoJsonLayer";

const ACCURACY_LAYERS: LayerDef[] = [
  { id: "my-location-accuracy-fill", type: "fill", paint: { "fill-color": "#2f7cf6", "fill-opacity": 0.12 } },
  { id: "my-location-accuracy-line", type: "line", paint: { "line-color": "#2f7cf6", "line-opacity": 0.4 } },
];

const DOT_LAYERS: LayerDef[] = [
  { id: "my-location-halo", type: "circle", paint: { "circle-radius": 12, "circle-color": "#ffffff" } },
  {
    id: "my-location-dot",
    type: "circle",
    paint: {
      "circle-radius": 7,
      // ручная подмена — оранжевая точка, настоящий GPS — синяя
      "circle-color": ["match", ["get", "source"], "manual", "#e08a00", "#2f7cf6"],
    },
  },
];

/** Синяя точка «я здесь» и круг точности: радиус в МЕТРАХ → полигон через turf.circle. */
export function MyLocationLayer() {
  const loc = useMapStore((s) => s.myLocation);

  const accuracy = useMemo(
    () =>
      loc ? circle([loc.lon, loc.lat], Math.max(loc.accuracyM, 5) / 1000, { steps: 48, units: "kilometers" }) : null,
    [loc],
  );
  const dot = useMemo<GeoJSON.Feature | null>(
    () =>
      loc
        ? {
            type: "Feature",
            properties: { source: loc.source },
            geometry: { type: "Point", coordinates: [loc.lon, loc.lat] },
          }
        : null,
    [loc],
  );

  useGeoJsonLayer("my-location-accuracy", accuracy, ACCURACY_LAYERS);
  useGeoJsonLayer("my-location", dot, DOT_LAYERS);
  return null;
}
