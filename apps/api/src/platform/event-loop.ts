import { monitorEventLoopDelay } from "node:perf_hooks";

/**
 * Задержка event loop: насколько опаздывают запланированные колбэки.
 * Если растёт до сотен миллисекунд — кто-то блокирует цикл синхронным кодом, и ждут ВСЕ запросы.
 */
export function startEventLoopMonitor() {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let lastMeanMs = 0;
  const timer = setInterval(() => {
    lastMeanMs = Number.isFinite(histogram.mean) ? histogram.mean / 1e6 : 0;
    histogram.reset();
  }, 5_000);
  timer.unref(); // не мешает процессу завершиться

  return {
    /** Средняя задержка за последние ~5 секунд, мс */
    lagMs(): number {
      const current = Number.isFinite(histogram.mean) ? histogram.mean / 1e6 : 0;
      return Math.round(Math.max(lastMeanMs, current) * 100) / 100;
    },
    stop(): void {
      clearInterval(timer);
      histogram.disable();
    },
  };
}

export type EventLoopMonitor = ReturnType<typeof startEventLoopMonitor>;
