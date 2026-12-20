import type { AdminDriverTrackResponse, AdminLiveDriver } from "@taxi/contracts";
import { useMemo, useState } from "react";
import { useServiceAreas } from "../api/hooks";
import { useAdminDriverTrack, useAdminLiveDrivers, useDevTrackingStats, useDevTrackingSweep } from "../api/tracking";
import { RoleLayout } from "../components/RoleLayout";
import { MyLocationLayer } from "../map/layers/MyLocationLayer";
import { ServiceAreaLayer } from "../map/layers/ServiceAreaLayer";
import { GeolocationWatcher, MapScreen } from "../map/MapScreen";
import { type LayerDef, useGeoJsonLayer } from "../map/useGeoJsonLayer";
import { useAppStore } from "../stores/app";
import { useToasts } from "../stores/toasts";

const SIM_URL = "http://127.0.0.1:3100";

const LIVE_DRIVER_LAYERS: LayerDef[] = [
  {
    id: "sim-live-drivers-circle",
    type: "circle",
    paint: {
      "circle-radius": 7,
      "circle-color": ["match", ["get", "status"], "online", "#22c55e", "paused", "#f59e0b", "#ef4444"],
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 2,
    },
  },
];

const TRACK_RAW_LAYERS: LayerDef[] = [
  { id: "sim-track-raw", type: "line", paint: { "line-color": "#ef4444", "line-width": 2, "line-dasharray": [2, 2] } },
];
const TRACK_FILT_LAYERS: LayerDef[] = [
  { id: "sim-track-filt", type: "line", paint: { "line-color": "#2563eb", "line-width": 3 } },
];
const TRACK_MATCH_LAYERS: LayerDef[] = [
  { id: "sim-track-match", type: "line", paint: { "line-color": "#16a34a", "line-width": 4, "line-opacity": 0.85 } },
];

function LiveDriversLayer({ drivers }: { drivers: AdminLiveDriver[] }) {
  const data = useMemo<GeoJSON.FeatureCollection>(
    () => ({
      type: "FeatureCollection",
      features: drivers.map((d) => ({
        type: "Feature",
        properties: { driverId: d.driverId, status: d.status, vehicleClass: d.vehicleClass },
        geometry: { type: "Point", coordinates: [d.lon, d.lat] },
      })),
    }),
    [drivers],
  );
  useGeoJsonLayer("sim-live-drivers", data, LIVE_DRIVER_LAYERS);
  return null;
}

function ThreeTracksLayer({ track }: { track: AdminDriverTrackResponse | undefined }) {
  const rawFc = useMemo<GeoJSON.FeatureCollection>(
    () => ({
      type: "FeatureCollection",
      features:
        track && track.raw.coordinates.length >= 2 ? [{ type: "Feature", properties: {}, geometry: track.raw }] : [],
    }),
    [track],
  );
  const filtFc = useMemo<GeoJSON.FeatureCollection>(
    () => ({
      type: "FeatureCollection",
      features:
        track && track.filtered.coordinates.length >= 2
          ? [{ type: "Feature", properties: {}, geometry: track.filtered }]
          : [],
    }),
    [track],
  );
  const matchFc = useMemo<GeoJSON.FeatureCollection>(
    () => ({
      type: "FeatureCollection",
      features:
        track && track.matched.coordinates.length > 0
          ? [{ type: "Feature", properties: {}, geometry: track.matched }]
          : [],
    }),
    [track],
  );

  useGeoJsonLayer("sim-track-raw-src", rawFc, TRACK_RAW_LAYERS);
  useGeoJsonLayer("sim-track-filt-src", filtFc, TRACK_FILT_LAYERS);
  useGeoJsonLayer("sim-track-match-src", matchFc, TRACK_MATCH_LAYERS);
  return null;
}

/** Панель симулятора (Фаза 6): боты-водители, живые метрики конвейера GPS и сравнение 3 треков (сырой / Калман / OSRM match). */
export function SimScreen() {
  const theme = useAppStore((s) => s.theme);
  const areas = useServiceAreas().data?.features ?? [];
  const live = useAdminLiveDrivers(true);
  const stats = useDevTrackingStats(true);
  const sweep = useDevTrackingSweep();
  const pushToast = useToasts((s) => s.push);

  const [mask, setMask] = useState(true);
  const [selectedDriverId, setSelectedDriverId] = useState<string | null>(null);
  const [botCount, setBotCount] = useState(5);
  const [speedMult, setSpeedMult] = useState(1);
  const [noiseM, setNoiseM] = useState(8);

  const track = useAdminDriverTrack(selectedDriverId);
  const drivers = live.data?.items ?? [];

  async function simFetch(path: string, method: string, body?: unknown) {
    try {
      const res = await fetch(`${SIM_URL}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      pushToast({ kind: "info", title: `Симулятор: ${method} ${path}`, detail: JSON.stringify(json).slice(0, 120) });
      void live.refetch();
    } catch {
      pushToast({
        kind: "error",
        title: "Симулятор не отвечает на :3100",
        detail: "Запусти процесс командой npm run dev:sim",
      });
    }
  }

  return (
    <RoleLayout screen="sim" fullBleed>
      <MapScreen cameraKey="sim" theme={theme} forceDebug>
        <GeolocationWatcher />
        <ServiceAreaLayer areas={areas} showMask={mask} />
        <MyLocationLayer />
        <LiveDriversLayer drivers={drivers} />
        <ThreeTracksLayer track={track.data} />

        <div className="layer-panel card list" style={{ maxWidth: 340, maxHeight: "82vh", overflowY: "auto" }}>
          <strong>Симулятор и трекинг (Фаза 6)</strong>
          <label>
            <input type="checkbox" checked={mask} onChange={(e) => setMask(e.target.checked)} /> маска «вне зоны»
          </label>

          {stats.data && (
            <div className="muted mono" style={{ fontSize: 11 }}>
              онлайн: {stats.data.onlineDrivers} · {stats.data.updatesPerSec} обн/с · Lua p95: {stats.data.luaP95Ms} мс
              · буфер БД: {stats.data.historyBuffer}
            </div>
          )}

          <div className="row" style={{ gap: 6 }}>
            <input
              type="number"
              className="input"
              style={{ width: 64 }}
              min={1}
              max={5}
              value={botCount}
              onChange={(e) => setBotCount(Number(e.target.value))}
              aria-label="Количество ботов"
            />
            <button
              type="button"
              className="btn btn--accent"
              onClick={() => simFetch("/bots", "POST", { count: botCount, seed: 42 })}
            >
              Запустить ботов
            </button>
            <button type="button" className="btn" onClick={() => simFetch("/bots", "DELETE")}>
              Стоп
            </button>
          </div>

          <div className="row" style={{ gap: 6, fontSize: "var(--text-xs)" }}>
            <label>
              Скорость ×{speedMult}
              <input
                type="range"
                min={1}
                max={10}
                value={speedMult}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setSpeedMult(v);
                  void simFetch("/control", "POST", { speedMultiplier: v });
                }}
              />
            </label>
            <label>
              Шум {noiseM} м
              <input
                type="range"
                min={0}
                max={40}
                value={noiseM}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setNoiseM(v);
                  void simFetch("/control", "POST", { noiseM: v });
                }}
              />
            </label>
          </div>

          <button type="button" className="btn" disabled={sweep.isPending} onClick={() => sweep.mutate()}>
            Проверить протухание (sweep)
          </button>

          <strong style={{ fontSize: "var(--text-xs)" }}>Водители на линии ({drivers.length})</strong>
          <div className="list" style={{ gap: 4 }}>
            {drivers.length === 0 && <span className="muted">Нет водителей на линии</span>}
            {drivers.map((d) => (
              <button
                key={d.driverId}
                type="button"
                className={`btn ${selectedDriverId === d.driverId ? "btn--accent" : ""}`}
                style={{ justifyContent: "space-between", fontSize: 11 }}
                onClick={() => setSelectedDriverId((cur) => (cur === d.driverId ? null : d.driverId))}
              >
                <span className="mono">
                  {d.driverId.slice(-6)} · {d.vehicleClass}
                </span>
                <span>{d.status}</span>
              </button>
            ))}
          </div>

          {track.data && (
            <div className="muted mono" style={{ fontSize: 11 }}>
              3 трека ({track.data.points} т.): 🔴 сырой · 🔵 Калман · 🟢 OSRM match (conf:{" "}
              {track.data.confidence.join(", ") || "—"}) · отброшено телепортов: {track.data.rejected.teleport}
            </div>
          )}
        </div>
      </MapScreen>
    </RoleLayout>
  );
}
