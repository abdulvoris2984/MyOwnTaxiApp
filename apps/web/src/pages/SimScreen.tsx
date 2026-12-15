import { useState } from "react";
import { useServiceAreas } from "../api/hooks";
import { RoleLayout } from "../components/RoleLayout";
import { MyLocationLayer } from "../map/layers/MyLocationLayer";
import { ServiceAreaLayer } from "../map/layers/ServiceAreaLayer";
import { TestCarLayer } from "../map/layers/TestCarLayer";
import { GeolocationWatcher, MapScreen } from "../map/MapScreen";
import { useAppStore } from "../stores/app";

/** Экран симулятора: широкая карта, переключатели слоёв, отладка всегда включена. Боты появятся в Фазе 6. */
export function SimScreen() {
  const theme = useAppStore((s) => s.theme);
  const areas = useServiceAreas().data?.features ?? [];
  const center = areas[0]?.properties.defaultCenter ?? { lat: 41.3111, lon: 69.2797 };
  const [mask, setMask] = useState(true);
  const [cars, setCars] = useState(true);

  return (
    <RoleLayout screen="sim" fullBleed>
      <MapScreen cameraKey="sim" theme={theme} forceDebug>
        <GeolocationWatcher />
        <ServiceAreaLayer areas={areas} showMask={mask} />
        <MyLocationLayer />
        {cars && <TestCarLayer center={center} />}
        <div className="layer-panel card">
          <strong>Слои</strong>
          <label>
            <input type="checkbox" checked={mask} onChange={(e) => setMask(e.target.checked)} /> маска «вне зоны»
          </label>
          <label>
            <input type="checkbox" checked={cars} onChange={(e) => setCars(e.target.checked)} /> тестовые машинки
            (азимуты 0°/45°/90°/200°)
          </label>
        </div>
      </MapScreen>
    </RoleLayout>
  );
}
