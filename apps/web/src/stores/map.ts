import { create } from "zustand";
import { readStorage, writeStorage } from "../lib/storage";

export type LocationSource = "gps" | "manual";
export type MyLocation = { lat: number; lon: number; accuracyM: number; source: LocationSource; ts: number };
export type GeoPermission = "unknown" | "granted" | "prompt" | "denied" | "unsupported";

type MapState = {
  /** Где пользователь: настоящий GPS браузера или dev-подмена (Alt+клик по карте) */
  myLocation: MyLocation | null;
  geoPermission: GeoPermission;
  geoError: string | null;
  /** Высота нижней панели — камера считает эту часть экрана закрытой (padding) */
  sheetHeightPx: number;
  /** Центр видимой части карты — под ним стоит пин */
  center: { lat: number; lon: number } | null;
  moving: boolean;
  debug: boolean;
  setGpsLocation: (loc: Omit<MyLocation, "source" | "ts">) => void;
  setManualLocation: (lat: number, lon: number, accuracyM?: number) => void;
  clearManualLocation: () => void;
  setGeoPermission: (p: GeoPermission) => void;
  setGeoError: (e: string | null) => void;
  setSheetHeight: (px: number) => void;
  setCenter: (c: { lat: number; lon: number }) => void;
  setMoving: (m: boolean) => void;
  toggleDebug: () => void;
};

/**
 * Состояние карты в Zustand. Сам объект карты MapLibre сюда НЕ кладём:
 * он несериализуемый и огромный — живёт в ref и раздаётся через React-контекст.
 */
export const useMapStore = create<MapState>((set, get) => ({
  myLocation: null,
  geoPermission: "unknown",
  geoError: null,
  sheetHeightPx: 0,
  center: null,
  moving: false,
  debug: readStorage("map:debug") === "1",
  // GPS не перетирает ручную подмену: пока она включена, она главнее
  setGpsLocation: (loc) => {
    if (get().myLocation?.source === "manual") return;
    set({ myLocation: { ...loc, source: "gps", ts: Date.now() }, geoError: null });
  },
  setManualLocation: (lat, lon, accuracyM = 10) =>
    set({ myLocation: { lat, lon, accuracyM, source: "manual", ts: Date.now() }, geoError: null }),
  clearManualLocation: () => set({ myLocation: null }),
  setGeoPermission: (geoPermission) => set({ geoPermission }),
  setGeoError: (geoError) => set({ geoError }),
  setSheetHeight: (sheetHeightPx) => set({ sheetHeightPx }),
  setCenter: (center) => set({ center }),
  setMoving: (moving) => set({ moving }),
  toggleDebug: () => {
    const debug = !get().debug;
    writeStorage("map:debug", debug ? "1" : "0");
    set({ debug });
  },
}));

export type Camera = { lon: number; lat: number; zoom: number; bearing: number; pitch: number };

/** Последнее положение камеры запоминается отдельно для каждой роли */
export function loadCamera(role: string): Camera | null {
  try {
    const raw = readStorage(`camera:${role}`);
    return raw ? (JSON.parse(raw) as Camera) : null;
  } catch {
    return null;
  }
}

export function saveCamera(role: string, camera: Camera): void {
  writeStorage(`camera:${role}`, JSON.stringify(camera));
}
