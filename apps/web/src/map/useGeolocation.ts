import { useEffect } from "react";
import { useMapStore } from "../stores/map";
import { useMap } from "./MapContext";

const ERRORS: Record<number, string> = {
  1: "Доступ к геолокации запрещён — укажи место вручную (Alt+клик по карте)",
  2: "Не удалось определить местоположение",
  3: "Геолокация не ответила вовремя",
};

/**
 * Следит за позицией браузера (watchPosition). На компьютере позиция определяется по Wi-Fi/IP —
 * точность сотни метров. Для тестов: DevTools → Sensors, или Alt+клик по карте (ручная подмена).
 */
export function useGeolocation(): void {
  const { map } = useMap();

  useEffect(() => {
    const { setGeoPermission, setGeoError, setGpsLocation } = useMapStore.getState();
    if (!("geolocation" in navigator)) {
      setGeoPermission("unsupported");
      return;
    }
    let status: PermissionStatus | null = null;
    navigator.permissions
      ?.query({ name: "geolocation" })
      .then((s) => {
        status = s;
        setGeoPermission(s.state);
        s.onchange = () => setGeoPermission(s.state);
      })
      .catch(() => {});

    const id = navigator.geolocation.watchPosition(
      (pos) => setGpsLocation({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracyM: pos.coords.accuracy }),
      (err) => setGeoError(ERRORS[err.code] ?? err.message),
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 20_000 },
    );
    return () => {
      navigator.geolocation.clearWatch(id);
      if (status) status.onchange = null;
    };
  }, []);

  // Alt+клик — «я здесь» (dev-подмена позиции для тестов в одиночку)
  useEffect(() => {
    if (!map) return;
    const onClick = (e: { originalEvent: MouseEvent; lngLat: { lat: number; lng: number } }) => {
      if (e.originalEvent.altKey) useMapStore.getState().setManualLocation(e.lngLat.lat, e.lngLat.lng);
    };
    map.on("click", onClick);
    return () => {
      map.off("click", onClick);
    };
  }, [map]);
}
