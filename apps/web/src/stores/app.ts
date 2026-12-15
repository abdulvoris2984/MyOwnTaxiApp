import { create } from "zustand";
import { getDevUserId, setDevUserId as persistDevUserId } from "../api/client";
import { readStorage, writeStorage } from "../lib/storage";

export type Theme = "light" | "dark";

const initialTheme: Theme =
  (readStorage("theme") as Theme | null) ??
  (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");

type AppState = {
  theme: Theme;
  /** Смещение часов: время сервера минус время браузера, мс */
  serverOffsetMs: number | null;
  /** Активный пользователь вкладки (X-Dev-User-Id, хранится в sessionStorage) */
  devUserId: string;
  setTheme: (theme: Theme) => void;
  setServerOffset: (ms: number) => void;
  setDevUserId: (userId: string) => void;
};

/** Zustand — маленькое хранилище клиентского состояния (тема, смещение часов). Данные сервера живут в TanStack Query. */
export const useAppStore = create<AppState>((set) => ({
  theme: initialTheme,
  serverOffsetMs: null,
  devUserId: getDevUserId(),
  setTheme: (theme) => {
    writeStorage("theme", theme);
    set({ theme });
  },
  setServerOffset: (serverOffsetMs) => set({ serverOffsetMs }),
  setDevUserId: (devUserId) => {
    persistDevUserId(devUserId);
    set({ devUserId });
  },
}));
