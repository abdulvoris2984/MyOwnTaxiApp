import type { GeoJSONSource, LayerSpecification, Map as MapLibreMap } from "maplibre-gl";
import { useEffect } from "react";
import { useMap } from "./MapContext";

type GeoJson = GeoJSON.FeatureCollection | GeoJSON.Feature;
/** Слой без поля source — источник подставит хук */
export type LayerDef = Omit<LayerSpecification, "source"> & { type: "fill" | "line" | "circle" | "symbol" };

const EMPTY: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] };

/** Первый слой подписей текущего стиля: наши заливки и линии вставляем ПОД него, чтобы названия улиц читались поверх. */
function firstLabelLayerId(map: MapLibreMap): string | undefined {
  return map.getStyle().layers.find((l) => l.type === "symbol")?.id;
}

/**
 * Подключает GeoJSON-источник и его слои к карте:
 * - добавляет после загрузки стиля и заново после каждой смены стиля (styleVersion);
 * - обновляет данные через setData (без пересоздания слоёв);
 * - всё удаляет при размонтировании — без утечек и ошибки «Source already exists» в StrictMode.
 * `layers` должен быть стабильным (константа или useMemo).
 */
export function useGeoJsonLayer(
  id: string,
  data: GeoJson | null,
  layers: LayerDef[],
  opts: { belowLabels?: boolean; visible?: boolean } = {},
): void {
  const { map, styleVersion } = useMap();
  const { belowLabels = false, visible = true } = opts;

  useEffect(() => {
    if (!map || styleVersion === 0) return;
    if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: EMPTY });
    const before = belowLabels ? firstLabelLayerId(map) : undefined;
    for (const layer of layers) {
      if (!map.getLayer(layer.id)) map.addLayer({ ...layer, source: id } as LayerSpecification, before);
    }
    return () => {
      try {
        for (const layer of layers) if (map.getLayer(layer.id)) map.removeLayer(layer.id);
        if (map.getSource(id)) map.removeSource(id);
      } catch {
        // карта уже уничтожена (map.remove()) — убирать нечего
      }
    };
  }, [map, styleVersion, id, layers, belowLabels]);

  useEffect(() => {
    if (!map || styleVersion === 0) return;
    (map.getSource(id) as GeoJSONSource | undefined)?.setData(data ?? EMPTY);
  }, [map, styleVersion, id, data]);

  useEffect(() => {
    if (!map || styleVersion === 0) return;
    for (const layer of layers) {
      if (map.getLayer(layer.id)) map.setLayoutProperty(layer.id, "visibility", visible ? "visible" : "none");
    }
  }, [map, styleVersion, layers, visible]);
}
