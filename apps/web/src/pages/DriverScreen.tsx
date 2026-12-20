import { useServiceAreas } from "../api/hooks";
import { useDriverProfile } from "../api/identity";
import { RoleLayout } from "../components/RoleLayout";
import { BottomSheet } from "../map/BottomSheet";
import { MyLocationLayer } from "../map/layers/MyLocationLayer";
import { ServiceAreaLayer } from "../map/layers/ServiceAreaLayer";
import { MapControls } from "../map/MapControls";
import { GeoBanner, GeolocationWatcher, MapScreen } from "../map/MapScreen";
import { findZone } from "../map/zone";
import { useMapStore } from "../stores/map";

function DriverSheet() {
  const areas = useServiceAreas().data?.features ?? [];
  const loc = useMapStore((s) => s.myLocation);
  const zone = loc ? findZone(areas, loc.lat, loc.lon) : undefined;
  const vehicle = useDriverProfile().data?.vehicles.find((v) => v.isCurrent);
  return (
    <div className="list">
      {vehicle && (
        <div className="row">
          <span>
            <span className="plate">{vehicle.plateDisplay}</span> {vehicle.make} {vehicle.model}
          </span>
          <span className="badge badge--ok">профиль одобрен · {vehicle.vehicleClass}</span>
        </div>
      )}
      <button type="button" className="btn btn--accent" disabled style={{ justifyContent: "center", padding: 14 }}>
        Выйти на линию · Фаза 6
      </button>
      <div className="muted">
        {!loc
          ? "Позиция неизвестна — разреши геолокацию или Alt+клик по карте"
          : zone
            ? `Ты в зоне «${zone.properties.name}»`
            : "Ты вне зоны обслуживания — заказов здесь не будет"}
      </div>
    </div>
  );
}

/** Экран водителя: тёмная карта всегда (меньше слепит ночью). */
export function DriverScreen() {
  const areas = useServiceAreas().data?.features ?? [];
  return (
    <RoleLayout screen="driver" fullBleed>
      <MapScreen cameraKey="driver" theme="dark">
        <GeolocationWatcher />
        <ServiceAreaLayer areas={areas} />
        <MyLocationLayer />
        <MapControls />
        <GeoBanner />
        <BottomSheet>
          <DriverSheet />
        </BottomSheet>
      </MapScreen>
    </RoleLayout>
  );
}
