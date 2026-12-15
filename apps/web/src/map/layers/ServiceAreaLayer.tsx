import type { ServiceAreaFeature } from "@taxi/contracts";
import { useMemo } from "react";
import { type LayerDef, useGeoJsonLayer } from "../useGeoJsonLayer";

const AREA_LAYERS: LayerDef[] = [
  { id: "service-area-fill", type: "fill", paint: { "fill-color": "#ffcc00", "fill-opacity": 0.04 } },
  {
    id: "service-area-line",
    type: "line",
    layout: { "line-join": "round" },
    paint: { "line-color": "#e0a800", "line-width": 2, "line-dasharray": [2, 2] },
  },
];

const MASK_LAYERS: LayerDef[] = [
  { id: "service-area-mask", type: "fill", paint: { "fill-color": "#000000", "fill-opacity": 0.28 } },
];

/** Прямоугольник «весь мир» в пределах Web Mercator. */
const WORLD: GeoJSON.Position[] = [
  [-180, -85],
  [180, -85],
  [180, 85],
  [-180, 85],
  [-180, -85],
];

/**
 * Маска «вне зоны»: полигон «весь мир» с дырками в форме зон обслуживания.
 * Всё, что снаружи, затемняется — сразу видно, где мы не работаем.
 */
function buildMask(areas: ServiceAreaFeature[]): GeoJSON.Feature<GeoJSON.Polygon> {
  const holes = areas.flatMap((a) => a.geometry.coordinates.map((polygon) => polygon[0] ?? []));
  return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [WORLD, ...holes] } };
}

export function ServiceAreaLayer({ areas, showMask = true }: { areas: ServiceAreaFeature[]; showMask?: boolean }) {
  const collection = useMemo<GeoJSON.FeatureCollection>(
    () => ({ type: "FeatureCollection", features: areas as unknown as GeoJSON.Feature[] }),
    [areas],
  );
  const mask = useMemo(() => buildMask(areas), [areas]);

  // Заливка и граница — под подписями улиц; маска — тоже под подписями, чтобы названия оставались читаемыми
  useGeoJsonLayer("service-area-mask", mask, MASK_LAYERS, { belowLabels: true, visible: showMask });
  useGeoJsonLayer("service-area", collection, AREA_LAYERS, { belowLabels: true });
  return null;
}
