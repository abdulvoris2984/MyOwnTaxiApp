import type { LatLon, PlacePrecision } from "@taxi/contracts";
import { create } from "zustand";
import { readStorage, writeStorage } from "../lib/storage";

export type DraftPointSource = "gps" | "pin" | "search" | "saved" | "recent";

export type DraftPoint = {
  source: DraftPointSource;
  title: string;
  subtitle: string | null;
  precision: PlacePrecision;
  /** Координата объекта из геокодера */
  location: LatLon;
  /** Точная точка, куда пользователь поставил пин (пригодится в Фазе 3 для привязки к дороге) */
  userPoint?: LatLon;
  placeId?: string | null;
  providerRef?: string;
  inServiceArea: boolean;
  entrance?: string | null;
  driverComment?: string | null;
};

export type ActiveAddressField = "pickup" | "dropoff";
export type PassengerUiMode = "idle" | "search" | "pin" | "places";

const LAST_PICKUP_STORAGE_KEY = "draft:last-pickup:v1";

function loadStoredPickup(): DraftPoint | null {
  try {
    const raw = readStorage(LAST_PICKUP_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DraftPoint;
    if (
      typeof parsed?.title === "string" &&
      typeof parsed?.location?.lat === "number" &&
      typeof parsed?.location?.lon === "number"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

type TripDraftState = {
  pickup: DraftPoint | null;
  dropoff: DraftPoint | null;
  activeField: ActiveAddressField | null;
  mode: PassengerUiMode;
  /** ID выбранной альтернативы маршрута ("r0", "r1" …) */
  selectedRouteId: string;
  /** Выбранный класс автомобиля ("econom", "comfort", "business", "xl") */
  selectedClass: string;
  setPickup: (point: DraftPoint | null) => void;
  setDropoff: (point: DraftPoint | null) => void;
  swapPoints: () => void;
  setSelectedRouteId: (routeId: string) => void;
  setSelectedClass: (vehicleClass: string) => void;
  openSearch: (field: ActiveAddressField) => void;
  openPin: (field: ActiveAddressField) => void;
  openPlacesManager: () => void;
  returnToIdle: () => void;
};

export const useTripDraftStore = create<TripDraftState>((set, get) => ({
  pickup: loadStoredPickup(),
  dropoff: null,
  activeField: null,
  mode: "idle",
  selectedRouteId: "r0",
  selectedClass: "econom",
  setPickup: (pickup) => {
    if (pickup?.inServiceArea) {
      writeStorage(LAST_PICKUP_STORAGE_KEY, JSON.stringify(pickup));
    }
    set({ pickup, selectedRouteId: "r0" });
  },
  setDropoff: (dropoff) => set({ dropoff, selectedRouteId: "r0" }),
  swapPoints: () => {
    const { pickup, dropoff } = get();
    set({ pickup: dropoff, dropoff: pickup, selectedRouteId: "r0" });
  },
  setSelectedRouteId: (selectedRouteId) => set({ selectedRouteId }),
  setSelectedClass: (selectedClass) => set({ selectedClass }),
  openSearch: (activeField) => set({ activeField, mode: "search" }),
  openPin: (activeField) => set({ activeField, mode: "pin" }),
  openPlacesManager: () => set({ mode: "places" }),
  returnToIdle: () => set({ mode: "idle", activeField: null }),
}));
