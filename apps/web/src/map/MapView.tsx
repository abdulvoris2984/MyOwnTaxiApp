import "maplibre-gl/dist/maplibre-gl.css";
import type { MapConfig, ServiceAreaFeature } from "@taxi/contracts";
import {
  AttributionControl,
  addProtocol,
  type LngLatBoundsLike,
  Map as MapLibreMap,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
} from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { Protocol } from "pmtiles";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { type Camera, loadCamera, saveCamera, useMapStore } from "../stores/map";
import { useToasts } from "../stores/toasts";
import { MapContext } from "./MapContext";
import { rewriteLabels } from "./style";

// Тайлы разбираются в фоновых Web Worker'ах. Vite пересобирает зависимости, и MapLibre не находит свой
// воркер по относительному пути — поэтому даём ему адрес файла явно (?url — «дай мне URL этого файла»).
setWorkerUrl(workerUrl);

// Протокол pmtiles:// — MapLibre читает тайлы прямо из одного файла .pmtiles по HTTP Range
const pmtilesProtocol = new Protocol();
addProtocol("pmtiles", pmtilesProtocol.tile);

// Общий для всех экземпляров карты «тормоз» тостов об ошибках: не чаще раза в 30 с
let lastErrorToastAt = 0;

type Props = {
  config: MapConfig;
  area: ServiceAreaFeature | undefined;
  theme: "light" | "dark";
  /** Ключ для запоминания камеры: passenger / driver / sim */
  cameraKey: string;
  children?: ReactNode;
};

// Пока зоны не загрузились — центр Ташкента (сквер Амира Темура)
const FALLBACK = { lat: 41.3111, lon: 69.2797, zoom: 11 };

/** Запомненная камера годится, только если она в границах текущей зоны: сменили город — начинаем с его центра */
function insideBounds(camera: Camera, bounds: [[number, number], [number, number]] | null | undefined): boolean {
  if (!bounds) return true;
  const [[w, s], [e, n]] = bounds;
  return camera.lon >= w && camera.lon <= e && camera.lat >= s && camera.lat <= n;
}

/**
 * Единственный экземпляр карты на экран. Создаётся ОДИН раз (объект живёт в ref, а не в стейте React),
 * уничтожается map.remove() при уходе со страницы — иначе копятся WebGL-контексты.
 */
export function MapView({ config, area, theme, cameraKey, children }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<MapLibreMap | null>(null);
  const [styleVersion, setStyleVersion] = useState(0);
  const styleUrl = theme === "dark" ? config.styles.dark : config.styles.light;
  const appliedStyleRef = useRef(styleUrl);
  const sheetHeightPx = useMapStore((s) => s.sheetHeightPx);

  // Создание карты — один раз на монтирование
  // biome-ignore lint/correctness/useExhaustiveDependencies: карта создаётся один раз; смену стиля обрабатывает эффект ниже
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const stored = loadCamera(cameraKey);
    const saved = stored && insideBounds(stored, area?.properties.maxBounds) ? stored : null;
    const center = area?.properties.defaultCenter ?? FALLBACK;
    const instance = new MapLibreMap({
      container,
      style: styleUrl,
      transformStyle: rewriteLabels(config.rewriteLabelsTo),
      center: saved ? [saved.lon, saved.lat] : [center.lon, center.lat],
      zoom: saved?.zoom ?? area?.properties.defaultZoom ?? FALLBACK.zoom,
      bearing: saved?.bearing ?? 0,
      pitch: saved?.pitch ?? 0,
      minZoom: config.minZoom,
      maxZoom: config.maxZoom,
      maxBounds: (area?.properties.maxBounds ?? undefined) as LngLatBoundsLike | undefined,
      attributionControl: false,
    });
    appliedStyleRef.current = styleUrl;
    instance.addControl(
      // текст атрибуции берётся из источников стиля (© OpenStreetMap, Protomaps / OpenFreeMap)
      new AttributionControl({ compact: true }),
      "bottom-right",
    );
    instance.addControl(new NavigationControl({ visualizePitch: true }), "top-right");
    instance.addControl(new ScaleControl({ unit: "metric" }), "bottom-left");

    instance.on("style.load", () => setStyleVersion((v) => v + 1));

    const { setCenter, setMoving } = useMapStore.getState();
    const publishCenter = () => {
      const c = instance.getCenter();
      setCenter({ lat: c.lat, lon: c.lng });
    };
    instance.on("load", publishCenter);
    instance.on("movestart", () => setMoving(true));
    instance.on("moveend", () => {
      setMoving(false);
      publishCenter();
      const c = instance.getCenter();
      saveCamera(cameraKey, {
        lon: c.lng,
        lat: c.lat,
        zoom: instance.getZoom(),
        bearing: instance.getBearing(),
        pitch: instance.getPitch(),
      });
    });

    // Ошибки загрузки (тайловый сервер недоступен и т. п.) — не чаще одного тоста в 30 с
    instance.on("error", (e) => {
      console.warn("Ошибка карты:", e.error?.message ?? e);
      if (Date.now() - lastErrorToastAt > 30_000) {
        lastErrorToastAt = Date.now();
        useToasts.getState().push({ kind: "error", title: "Карта загружается с ошибками", detail: e.error?.message });
      }
    });
    instance.on("webglcontextlost", () =>
      useToasts.getState().push({ kind: "error", title: "Графика карты сброшена (WebGL)", detail: "Обнови страницу" }),
    );

    // Контейнер мог поменять размер (поворот телефона, панель) — пересчитать холст
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(container);

    setMap(instance);
    return () => {
      observer.disconnect();
      instance.remove();
      setMap(null);
      setStyleVersion(0);
    };
  }, []);

  // Смена темы / источника тайлов → новый стиль. Наши слои переподключатся по styleVersion.
  useEffect(() => {
    if (!map || appliedStyleRef.current === styleUrl) return;
    appliedStyleRef.current = styleUrl;
    map.setStyle(styleUrl, { transformStyle: rewriteLabels(config.rewriteLabelsTo) });
  }, [map, styleUrl, config.rewriteLabelsTo]);

  // Нижняя панель закрывает часть карты: камера и «центр» считаются по видимой части
  useEffect(() => {
    map?.setPadding({ top: 0, left: 0, right: 0, bottom: sheetHeightPx });
  }, [map, sheetHeightPx]);

  return (
    <MapContext.Provider value={{ map, styleVersion }}>
      {/* --sheet-h поднимает нижние элементы управления (атрибуция, масштаб) над панелью */}
      <div className="map-root" style={{ "--sheet-h": `${sheetHeightPx}px` } as React.CSSProperties}>
        <div ref={containerRef} className="map-canvas" />
        {map && children}
      </div>
    </MapContext.Provider>
  );
}
