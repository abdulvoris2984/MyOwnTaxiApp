import { useMapStore } from "../stores/map";

type Props = {
  /** Надпись над пином (например, «Определяем адрес…» или найденный адрес в режиме выбора на карте) */
  label?: string | null;
  /** Буква внутри головки пина: A (подача) или B (назначение) */
  badge?: "A" | "B";
};

/**
 * Пин в центре экрана — главный приём выбора точки подачи: пин неподвижен, карта двигается под ним.
 * Стоит по центру ВИДИМОЙ части карты (над нижней панелью). Пока карта движется — «приподнимается».
 */
export function CenterPin({ label, badge }: Props) {
  const moving = useMapStore((s) => s.moving);
  const sheet = useMapStore((s) => s.sheetHeightPx);
  const center = useMapStore((s) => s.center);

  const fallbackCoords = center && !moving ? `${center.lat.toFixed(6)}, ${center.lon.toFixed(6)}` : null;
  const displayLabel = label !== undefined ? label : fallbackCoords;

  return (
    <div className="center-pin" style={{ bottom: `calc(50% + ${sheet / 2}px)` }} aria-hidden>
      {displayLabel && (
        <div className={`center-pin__label ${label === undefined ? "mono" : "center-pin__label--address"}`}>
          {displayLabel}
        </div>
      )}
      <div
        className={`center-pin__head ${moving ? "center-pin__head--lifted" : ""} ${
          badge === "B" ? "center-pin__head--dropoff" : ""
        }`}
      >
        {badge ? <span className="center-pin__badge">{badge}</span> : null}
      </div>
      <div className="center-pin__stick" />
      <div className={`center-pin__shadow ${moving ? "center-pin__shadow--lifted" : ""}`} />
    </div>
  );
}
