import { useMapStore } from "../stores/map";

/**
 * Пин в центре экрана — главный приём выбора точки подачи: пин неподвижен, карта двигается под ним.
 * Стоит по центру ВИДИМОЙ части карты (над нижней панелью). Пока карта движется — «приподнимается».
 */
export function CenterPin() {
  const moving = useMapStore((s) => s.moving);
  const sheet = useMapStore((s) => s.sheetHeightPx);
  const center = useMapStore((s) => s.center);

  return (
    <div className="center-pin" style={{ bottom: `calc(50% + ${sheet / 2}px)` }} aria-hidden>
      <div className={`center-pin__head ${moving ? "center-pin__head--lifted" : ""}`} />
      <div className="center-pin__stick" />
      <div className={`center-pin__shadow ${moving ? "center-pin__shadow--lifted" : ""}`} />
      {center && !moving && (
        <div className="center-pin__label mono">
          {center.lat.toFixed(6)}, {center.lon.toFixed(6)}
        </div>
      )}
    </div>
  );
}
