import { lonLatToTile, metersPerPixel } from "@taxi/geo";
import { useEffect, useState } from "react";
import { useMap } from "./MapContext";

/** Наш архив тайлов нарезан до зума 14; ближе MapLibre «доувеличивает» тайлы 14-го зума (overzoom). */
const DATA_MAX_ZOOM = 14;

type Stats = { zoom: number; bearing: number; pitch: number; lat: number; lon: number };

/**
 * Отладочный оверлей: камера, метров в пикселе и номер тайла под курсором — по НАШЕЙ формуле
 * из @taxi/geo (сверь с сеткой тайлов, которую рисует сама карта). Плюс FPS.
 */
export function DebugOverlay() {
  const { map } = useMap();
  const [stats, setStats] = useState<Stats | null>(null);
  const [cursor, setCursor] = useState<{ lat: number; lon: number } | null>(null);
  const [fps, setFps] = useState(0);
  const [boundaries, setBoundaries] = useState(false);
  const [collisions, setCollisions] = useState(false);

  useEffect(() => {
    if (!map) return;
    const update = () => {
      const c = map.getCenter();
      setStats({ zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch(), lat: c.lat, lon: c.lng });
    };
    const onMove = (e: { lngLat: { lat: number; lng: number } }) => setCursor({ lat: e.lngLat.lat, lon: e.lngLat.lng });
    update();
    map.on("move", update);
    map.on("mousemove", onMove);
    return () => {
      map.off("move", update);
      map.off("mousemove", onMove);
    };
  }, [map]);

  // FPS: сколько кадров браузер успевает нарисовать за секунду
  useEffect(() => {
    let frames = 0;
    let last = performance.now();
    let raf = 0;
    const loop = (t: number) => {
      frames++;
      if (t - last >= 1000) {
        setFps(Math.round((frames * 1000) / (t - last)));
        frames = 0;
        last = t;
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    if (!map) return;
    map.showTileBoundaries = boundaries;
    map.showCollisionBoxes = collisions;
  }, [map, boundaries, collisions]);

  if (!stats) return null;
  const tileZ = Math.min(Math.floor(stats.zoom), DATA_MAX_ZOOM);
  const tile = cursor ? lonLatToTile(cursor.lon, cursor.lat, tileZ) : null;

  return (
    <div className="debug-overlay mono">
      <div>
        центр {stats.lat.toFixed(6)}, {stats.lon.toFixed(6)}
      </div>
      <div>
        зум {stats.zoom.toFixed(2)} · азимут {stats.bearing.toFixed(0)}° · наклон {stats.pitch.toFixed(0)}°
      </div>
      <div>{metersPerPixel(stats.lat, stats.zoom).toFixed(2)} м/px</div>
      <div>
        тайл под курсором: {tile ? `${tile.z}/${tile.x}/${tile.y}` : "—"}
        {stats.zoom >= DATA_MAX_ZOOM + 1 ? " (overzoom)" : ""}
      </div>
      <div>{fps} FPS</div>
      <label>
        <input type="checkbox" checked={boundaries} onChange={(e) => setBoundaries(e.target.checked)} /> сетка тайлов
      </label>
      <label>
        <input type="checkbox" checked={collisions} onChange={(e) => setCollisions(e.target.checked)} /> коллизии
        подписей
      </label>
    </div>
  );
}
