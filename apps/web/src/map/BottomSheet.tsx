import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useMapStore } from "../stores/map";

/** Точки фиксации нижней панели в долях высоты экрана: свернута / половина / развернута */
const SNAPS = [0.16, 0.45, 0.85];

/**
 * Выдвижная нижняя панель (как в Uber / Яндекс Go). Тянется пальцем или мышью (Pointer Events),
 * при отпускании «доезжает» до ближайшей точки фиксации с учётом скорости жеста.
 * Свою высоту сообщает в стор — карта делает setPadding и центр уезжает в видимую часть.
 */
export function BottomSheet({ children, initialSnap = 0 }: { children: ReactNode; initialSnap?: number }) {
  const [viewport, setViewport] = useState(() => window.innerHeight);
  const [snapIndex, setSnapIndex] = useState(initialSnap);
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const drag = useRef<{ startY: number; startH: number; lastY: number; lastT: number; velocity: number } | null>(null);
  const setSheetHeight = useMapStore((s) => s.setSheetHeight);

  useEffect(() => {
    const onResize = () => setViewport(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const snapHeight = Math.round((SNAPS[snapIndex] ?? SNAPS[0] ?? 0.16) * viewport);
  const height = dragHeight ?? snapHeight;

  useEffect(() => {
    setSheetHeight(height);
  }, [height, setSheetHeight]);
  useEffect(() => () => setSheetHeight(0), [setSheetHeight]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
      drag.current = { startY: e.clientY, startH: height, lastY: e.clientY, lastT: e.timeStamp, velocity: 0 };
    },
    [height],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const dt = Math.max(e.timeStamp - d.lastT, 1);
      d.velocity = (d.lastY - e.clientY) / dt; // px/мс, «вверх» — положительно
      d.lastY = e.clientY;
      d.lastT = e.timeStamp;
      const min = (SNAPS[0] ?? 0.16) * viewport;
      const max = (SNAPS[SNAPS.length - 1] ?? 0.85) * viewport;
      setDragHeight(Math.min(max, Math.max(min, d.startH + (d.startY - e.clientY))));
    },
    [viewport],
  );

  const onPointerUp = useCallback(() => {
    const d = drag.current;
    drag.current = null;
    if (!d || dragHeight === null) return;
    // инерция: быстрый жест «докидывает» панель на ~250 мс вперёд
    const projected = dragHeight + d.velocity * 250;
    let best = 0;
    SNAPS.forEach((s, i) => {
      if (Math.abs(s * viewport - projected) < Math.abs((SNAPS[best] ?? 0) * viewport - projected)) best = i;
    });
    setSnapIndex(best);
    setDragHeight(null);
  }, [dragHeight, viewport]);

  return (
    <section
      className={`sheet ${dragHeight === null ? "sheet--animated" : ""}`}
      style={{ height }}
      aria-label="Панель заказа"
    >
      <button
        type="button"
        className="sheet__handle"
        aria-label="Потяни, чтобы развернуть панель"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={() => dragHeight === null && setSnapIndex((i) => (i + 1) % SNAPS.length)}
      />
      <div className="sheet__content">{children}</div>
    </section>
  );
}
