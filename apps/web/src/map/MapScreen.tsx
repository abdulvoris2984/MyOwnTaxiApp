import type { ReactNode } from "react";
import { useMapConfig, useServiceAreas } from "../api/hooks";
import { useMapStore } from "../stores/map";
import { DebugOverlay } from "./DebugOverlay";
import { MapView } from "./MapView";
import { useGeolocation } from "./useGeolocation";

/** Ждём настройки карты и зоны обслуживания с сервера, потом создаём карту. */
export function MapScreen({
  cameraKey,
  theme,
  children,
  forceDebug = false,
}: {
  cameraKey: string;
  theme: "light" | "dark";
  children?: ReactNode;
  forceDebug?: boolean;
}) {
  const config = useMapConfig();
  const areas = useServiceAreas();
  const debug = useMapStore((s) => s.debug);

  if (config.isError) {
    return <div className="placeholder">Не удалось получить настройки карты — запущен ли API (npm run dev)?</div>;
  }
  if (!config.data || areas.isPending) return <div className="placeholder">Загружаю карту…</div>;

  return (
    <MapView config={config.data} area={areas.data?.features[0]} theme={theme} cameraKey={cameraKey}>
      {children}
      {(debug || forceDebug) && <DebugOverlay />}
    </MapView>
  );
}

/** Включает слежение за геопозицией и Alt+клик (должен стоять внутри MapView). */
export function GeolocationWatcher() {
  useGeolocation();
  return null;
}

/** Баннер о проблемах с геолокацией. */
export function GeoBanner() {
  const permission = useMapStore((s) => s.geoPermission);
  const error = useMapStore((s) => s.geoError);
  const loc = useMapStore((s) => s.myLocation);
  if (loc?.source === "manual") return null;
  const text =
    permission === "denied"
      ? "Геолокация запрещена — включи её в браузере или укажи место вручную: Alt+клик по карте"
      : permission === "unsupported"
        ? "Браузер не поддерживает геолокацию — Alt+клик по карте"
        : error;
  return text ? <div className="map-banner">{text}</div> : null;
}
