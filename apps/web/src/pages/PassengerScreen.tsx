import { useServiceAreas } from "../api/hooks";
import { RoleLayout } from "../components/RoleLayout";
import { BottomSheet } from "../map/BottomSheet";
import { CenterPin } from "../map/CenterPin";
import { MyLocationLayer } from "../map/layers/MyLocationLayer";
import { ServiceAreaLayer } from "../map/layers/ServiceAreaLayer";
import { MapControls } from "../map/MapControls";
import { GeoBanner, GeolocationWatcher, MapScreen } from "../map/MapScreen";
import { findZone } from "../map/zone";
import { useAppStore } from "../stores/app";
import { useMapStore } from "../stores/map";

function LocationStatus() {
  const loc = useMapStore((s) => s.myLocation);
  if (!loc) return <div className="muted">Определяю, где ты… (или Alt+клик по карте)</div>;
  return (
    <div className="muted">
      {loc.source === "manual" ? "Позиция задана вручную" : `GPS · точность ±${Math.round(loc.accuracyM)} м`}
    </div>
  );
}

function PassengerSheet() {
  const areas = useServiceAreas().data?.features ?? [];
  const center = useMapStore((s) => s.center);
  const zone = center ? findZone(areas, center.lat, center.lon) : undefined;

  return (
    <div className="list">
      <h2 style={{ margin: 0, fontSize: "var(--text-lg)" }}>Куда едем?</h2>
      <div className={`zone-chip ${zone ? "zone-chip--ok" : "zone-chip--bad"}`}>
        {center ? (zone ? `Точка подачи в зоне: ${zone.properties.name}` : "Здесь мы пока не работаем") : "…"}
      </div>
      <input className="input" placeholder="Откуда — появится в Фазе 2 (геокодинг)" disabled />
      <input className="input" placeholder="Куда — появится в Фазе 2" disabled />
      <LocationStatus />
    </div>
  );
}

export function PassengerScreen() {
  const theme = useAppStore((s) => s.theme);
  const areas = useServiceAreas().data?.features ?? [];
  return (
    <RoleLayout screen="passenger" fullBleed>
      <MapScreen cameraKey="passenger" theme={theme}>
        <GeolocationWatcher />
        <ServiceAreaLayer areas={areas} />
        <MyLocationLayer />
        <CenterPin />
        <MapControls />
        <GeoBanner />
        <BottomSheet>
          <PassengerSheet />
        </BottomSheet>
      </MapScreen>
    </RoleLayout>
  );
}
