import type { Map as MapLibreMap } from "maplibre-gl";
import { createContext, useContext } from "react";

export type MapContextValue = {
  map: MapLibreMap | null;
  /**
   * Растёт на каждом событии style.load. Смена стиля (тема!) удаляет ВСЕ наши источники,
   * слои и картинки — слои переподключаются, когда меняется это число.
   */
  styleVersion: number;
};

export const MapContext = createContext<MapContextValue>({ map: null, styleVersion: 0 });

export const useMap = () => useContext(MapContext);
