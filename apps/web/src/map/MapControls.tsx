import { useMapStore } from "../stores/map";
import { useMap } from "./MapContext";

/** Кнопки поверх карты: «где я», отладка, сброс ручной позиции. */
export function MapControls() {
  const { map } = useMap();
  const loc = useMapStore((s) => s.myLocation);
  const debug = useMapStore((s) => s.debug);
  const toggleDebug = useMapStore((s) => s.toggleDebug);
  const clearManual = useMapStore((s) => s.clearManualLocation);

  return (
    <div className="map-controls">
      <button
        type="button"
        className="map-btn"
        disabled={!loc}
        title={loc ? "Показать, где я" : "Позиция ещё не известна"}
        onClick={() => loc && map?.flyTo({ center: [loc.lon, loc.lat], zoom: Math.max(map.getZoom(), 15) })}
      >
        ◎
      </button>
      <button
        type="button"
        className={`map-btn ${debug ? "map-btn--active" : ""}`}
        title="Отладка"
        onClick={toggleDebug}
      >
        {"</>"}
      </button>
      {loc?.source === "manual" && (
        <button type="button" className="map-btn" title="Сбросить ручную позицию" onClick={clearManual}>
          ✕
        </button>
      )}
    </div>
  );
}
