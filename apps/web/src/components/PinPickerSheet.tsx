import type { LatLon, PlacePrecision, ServiceAreaFeature } from "@taxi/contracts";
import { distanceMeters } from "@taxi/geo";
import { useEffect, useState } from "react";
import { useRecordRecentPlace, useResolvePlace, useReverseGeocode } from "../api/hooks";
import { CenterPin } from "../map/CenterPin";
import { useMap } from "../map/MapContext";
import { findZone } from "../map/zone";
import { useMapStore } from "../stores/map";
import { type ActiveAddressField, type DraftPoint, useTripDraftStore } from "../stores/trip-draft";

const MIN_REVERSE_SHIFT_M = 10;

function formatHonestTitle(
  precision: PlacePrecision,
  title: string,
  coords: LatLon,
): { displayTitle: string; precisionNote: string } {
  if (precision === "house") {
    return { displayTitle: title, precisionNote: "Точность: здание / объект" };
  }
  if (precision === "street") {
    return { displayTitle: `${title} (без номера дома)`, precisionNote: "Точность: улица" };
  }
  if (precision === "area") {
    return { displayTitle: `${title} (район)`, precisionNote: "Точность: район" };
  }
  return {
    displayTitle: `Точка на карте · ${coords.lat.toFixed(5)}, ${coords.lon.toFixed(5)}`,
    precisionNote: "Рядом нет адресов в базе OSM",
  };
}

/**
 * Режим «Указать на карте»:
 * - обратный геокодинг запускается ТОЛЬКО на событии остановки карты (!moving)
 *   и только если пин сдвинулся больше чем на 10 м от прошлого запроса;
 * - на клиенте мгновенно проверяем полигон зоны Ташкента (для подачи вне зоны кнопка «Готово» блокируется).
 */
export function PinPickerOverlay({ field, areas }: { field: ActiveAddressField; areas: ServiceAreaFeature[] }) {
  const { map } = useMap();
  const center = useMapStore((s) => s.center);
  const moving = useMapStore((s) => s.moving);
  const pickup = useTripDraftStore((s) => s.pickup);
  const dropoff = useTripDraftStore((s) => s.dropoff);
  const setPickup = useTripDraftStore((s) => s.setPickup);
  const setDropoff = useTripDraftStore((s) => s.setDropoff);
  const returnToIdle = useTripDraftStore((s) => s.returnToIdle);

  const [settledPoint, setSettledPoint] = useState<LatLon | null>(() => center);
  const resolvePlace = useResolvePlace();
  const recordRecent = useRecordRecentPlace();

  // При входе в режим пина центрируем камеру на уже выбранной точке этого поля (если она есть)
  // biome-ignore lint/correctness/useExhaustiveDependencies: центрирование нужно только один раз при открытии режима
  useEffect(() => {
    const target = field === "pickup" ? pickup?.location : dropoff?.location;
    if (map && target) {
      map.easeTo({ center: [target.lon, target.lat], zoom: Math.max(map.getZoom(), 16), duration: 350 });
    }
  }, [field]);

  // Триггер reverse — только после остановки движения карты (!moving) и сдвига > 10 м
  useEffect(() => {
    if (moving || !center) return;
    setSettledPoint((prev) => {
      if (!prev) return center;
      return distanceMeters(prev, center) > MIN_REVERSE_SHIFT_M ? center : prev;
    });
  }, [moving, center]);

  const reverse = useReverseGeocode(settledPoint, { enabled: !moving && Boolean(settledPoint) });
  const activeCenter = center ?? settledPoint ?? { lat: 41.3111, lon: 69.2797 };
  const clientInZone = areas.length === 0 ? true : Boolean(findZone(areas, activeCenter.lat, activeCenter.lon));

  const item = reverse.data?.item ?? null;
  const precision: PlacePrecision = item ? item.precision : "coordinates";
  const inServiceArea = item ? item.inServiceArea && clientInZone : clientInZone;

  const isDetermining = moving || reverse.isFetching;
  const { displayTitle, precisionNote } = item
    ? formatHonestTitle(item.precision, item.title, activeCenter)
    : formatHonestTitle("coordinates", "", activeCenter);

  const pinLabel = isDetermining ? "Определяем адрес…" : displayTitle;
  const pickupBlockedOutside = field === "pickup" && !inServiceArea;

  async function handleConfirm() {
    if (pickupBlockedOutside || isDetermining) return;

    const geocodedLocation = item?.location ?? activeCenter;
    const compoundId = item?.id ?? `manual:coords:${activeCenter.lat.toFixed(6)},${activeCenter.lon.toFixed(6)}`;
    const providerRef = item?.providerRef ?? `coords:${activeCenter.lat.toFixed(6)},${activeCenter.lon.toFixed(6)}`;

    let placeId: string | null = null;
    try {
      const resolved = await resolvePlace.mutateAsync({
        id: compoundId,
        title: displayTitle,
        subtitle: item?.subtitle ?? null,
        category: item?.category ?? "locality",
        address: item?.address,
        location: geocodedLocation,
      });
      placeId = resolved.placeId;
    } catch {
      // если запись в geo.places временно недоступна, черновик точки всё равно сохраняем
    }

    const point: DraftPoint = {
      source: "pin",
      title: displayTitle,
      subtitle: item?.subtitle ?? null,
      precision,
      location: geocodedLocation,
      userPoint: activeCenter,
      placeId,
      providerRef,
      inServiceArea,
    };

    if (field === "pickup") {
      setPickup(point);
    } else {
      setDropoff(point);
    }

    recordRecent.mutate({
      role: field,
      placeKey: providerRef,
      title: displayTitle,
      subtitle: item?.subtitle ?? null,
      location: geocodedLocation,
    });

    returnToIdle();
  }

  return (
    <>
      <CenterPin badge={field === "pickup" ? "A" : "B"} label={pinLabel} />
      <section className="pin-panel card" aria-label="Подтверждение точки на карте">
        <div className="row">
          <span className="muted" style={{ fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em" }}>
            {field === "pickup" ? "Точка подачи (A)" : "Точка назначения (B)"}
          </span>
          {reverse.data && !isDetermining && (
            <span className="badge-meta mono">
              {reverse.data.cached ? "cache hit" : `${reverse.data.tookMs} мс`}
              {reverse.data.degraded ? " · degraded" : ""}
            </span>
          )}
        </div>

        <div className="pin-panel__title">{isDetermining ? "Определяем адрес…" : displayTitle}</div>
        <div className="muted">
          {isDetermining ? "Двигайте карту под пином" : [item?.subtitle, precisionNote].filter(Boolean).join(" · ")}
        </div>

        {pickupBlockedOutside && (
          <div className="alert alert--danger">
            Точка находится за пределами зоны обслуживания Ташкента — подача машины сюда недоступна.
          </div>
        )}

        {reverse.isError && !isDetermining && (
          <div className="alert alert--warn">
            Геокодер недоступен — точка будет сохранена по координатам карты ({activeCenter.lat.toFixed(5)},{" "}
            {activeCenter.lon.toFixed(5)}).
          </div>
        )}

        <div className="row" style={{ marginTop: "var(--space-2)" }}>
          <button type="button" className="btn" onClick={returnToIdle}>
            Назад
          </button>
          <button
            type="button"
            className="btn btn--accent"
            style={{ flex: 1, justifyContent: "center" }}
            disabled={isDetermining || pickupBlockedOutside || resolvePlace.isPending}
            onClick={handleConfirm}
          >
            {resolvePlace.isPending ? "Сохраняю…" : "Готово"}
          </button>
        </div>
      </section>
    </>
  );
}
