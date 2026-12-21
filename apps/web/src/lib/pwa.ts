import { useEffect } from "react";

type BeforeInstallPromptEvent = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let waitingWorker: ServiceWorker | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const fn of listeners) fn();
}

export function subscribePwa(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getPwaState() {
  return {
    canInstall: deferredInstallPrompt !== null,
    updateReady: waitingWorker !== null,
  };
}

export async function promptPwaInstall(): Promise<void> {
  if (!deferredInstallPrompt) return;
  const ev = deferredInstallPrompt;
  deferredInstallPrompt = null;
  notify();
  await ev.prompt();
  await ev.userChoice;
}

export function applyPwaUpdate(): void {
  if (!waitingWorker) return;
  waitingWorker.postMessage({ type: "SKIP_WAITING" });
  waitingWorker = null;
  notify();
  window.location.reload();
}

/** Регистрирует Service Worker (PWA) и отслеживает обновления / событие установки. */
export function registerServiceWorker(): void {
  if (typeof window === "undefined") return;

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e as BeforeInstallPromptEvent;
    notify();
  });

  if (!("serviceWorker" in navigator)) return;
  // В локальном dev на Vite HMR SW не мешает отладке, но регистрируем безопасно в production / preview
  if (import.meta.env.DEV) return;

  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        if (reg.waiting) {
          waitingWorker = reg.waiting;
          notify();
        }
        reg.addEventListener("updatefound", () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              waitingWorker = installing;
              notify();
            }
          });
        });
      })
      .catch(() => undefined);
  });
}

/**
 * Screen Wake Lock API для экрана водителя (Фаза 15):
 * удерживает экран включённым и автоматически восстанавливает блокировку после возврата на вкладку.
 */
export function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active || typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    let sentinel: { release(): Promise<void> } | null = null;
    let cancelled = false;

    const acquire = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> };
        };
        if (!nav.wakeLock || cancelled) return;
        sentinel = await nav.wakeLock.request("screen");
      } catch {
        // Браузер может отказать (например, режим энергосбережения) — не критично
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") void acquire();
    };

    void acquire();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      void sentinel?.release().catch(() => undefined);
    };
  }, [active]);
}
