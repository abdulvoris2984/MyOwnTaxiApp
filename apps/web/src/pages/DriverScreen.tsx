import { RouteResponse } from "@taxi/contracts";
import { RouteFollower } from "@taxi/sim-core";
import { useEffect, useRef, useState } from "react";
import { apiRequest } from "../api/client";
import { useCurrentOffer } from "../api/dispatch";
import { useServiceAreas } from "../api/hooks";
import { useDriverProfile } from "../api/identity";
import { useActiveDriverOrder, useDriverOrderAction } from "../api/orders";
import { useCreatePayout, useDriverBalance } from "../api/payments";
import {
  useDriverState,
  useEndShift,
  usePauseShift,
  useResumeShift,
  useStartShift,
  useTakeoverShift,
} from "../api/tracking";
import { useTripSnapshot } from "../api/trip";
import { DriverOfferOverlay } from "../components/DriverOfferOverlay";
import { RoleLayout } from "../components/RoleLayout";
import { TripChatBox } from "../components/TripChatBox";
import { formatMoneyMinor } from "../lib/money";
import { BottomSheet } from "../map/BottomSheet";
import { MyLocationLayer } from "../map/layers/MyLocationLayer";
import { ServiceAreaLayer } from "../map/layers/ServiceAreaLayer";
import { MapControls } from "../map/MapControls";
import { GeoBanner, GeolocationWatcher, MapScreen } from "../map/MapScreen";
import { findZone } from "../map/zone";
import { useRealtime, useRealtimeEvent } from "../realtime/RealtimeProvider";
import { useMapStore } from "../stores/map";
import { useToasts } from "../stores/toasts";

const DRIVER_STATUS_LABELS: Record<string, string> = {
  offline: "Не на линии",
  online: "На линии · жду заказ",
  paused: "Перерыв",
  stale: "Протух (нет GPS > 30 с)",
  offered: "Входящий оффер",
  assigned: "Еду к пассажиру",
  on_trip: "В поездке",
};

function DriverSheet() {
  const areas = useServiceAreas().data?.features ?? [];
  const loc = useMapStore((s) => s.myLocation);
  const setManualLocation = useMapStore((s) => s.setManualLocation);
  const zone = loc ? findZone(areas, loc.lat, loc.lon) : undefined;
  const vehicle = useDriverProfile().data?.vehicles.find((v) => v.isCurrent);

  const stateQuery = useDriverState(true);
  const balanceQuery = useDriverBalance(true);
  const createPayout = useCreatePayout();
  const currentOfferQuery = useCurrentOffer(true);
  const activeOrderQuery = useActiveDriverOrder(true);
  const orderAction = useDriverOrderAction();
  const startShift = useStartShift();
  const pauseShift = usePauseShift();
  const resumeShift = useResumeShift();
  const endShift = useEndShift();
  const takeover = useTakeoverShift();
  const rt = useRealtime();
  const pushToast = useToasts((s) => s.push);

  const [manualDriving, setManualDriving] = useState(false);
  const [sentCount, setSentCount] = useState(0);
  const [pinInput, setPinInput] = useState("");
  const seqRef = useRef(1);
  const followerRef = useRef<RouteFollower | null>(null);
  const activeOrder = activeOrderQuery.data?.order ?? null;
  const driverTripSnap = useTripSnapshot(activeOrder?.id, Boolean(activeOrder));

  const dState = stateQuery.data;
  const status = dState?.status ?? "offline";
  const isOnline = status === "online" || status === "paused" || status === "stale";

  useRealtimeEvent("driver.status.changed", () => {
    void stateQuery.refetch();
  });

  useRealtimeEvent("order.status.changed", () => {
    void activeOrderQuery.refetch();
    void stateQuery.refetch();
  });

  useRealtimeEvent("offer.created", () => {
    void currentOfferQuery.refetch();
    void stateQuery.refetch();
  });

  useRealtimeEvent("offer.cancelled", (raw) => {
    const p = raw as { reason?: string };
    pushToast({
      kind: "info",
      title:
        p.reason === "expired"
          ? "Время оффера вышло"
          : p.reason === "order_cancelled"
            ? "Пассажир отменил заказ"
            : "Оффер снят",
    });
    void currentOfferQuery.refetch();
    void stateQuery.refetch();
  });

  useRealtimeEvent("driver.device.replaced", () => {
    setManualDriving(false);
    pushToast({ kind: "error", title: "Смена перехвачена на другое устройство" });
    void stateQuery.refetch();
  });

  useEffect(() => {
    if (!isOnline || !dState?.deviceSessionId || !rt) return;
    const intervalMs = manualDriving ? 1_500 : dState.sendIntervalMs;

    const timer = window.setInterval(() => {
      let point = useMapStore.getState().myLocation;
      let speedMps = 0;
      let headingDeg = 0;

      if (manualDriving && followerRef.current) {
        const next = followerRef.current.advance(1.5, 11.5);
        setManualLocation(next.lat, next.lon, 8);
        point = { lat: next.lat, lon: next.lon, accuracyM: 8, source: "manual", ts: Date.now() };
        speedMps = next.speedMps;
        headingDeg = next.bearingDeg;
        if (next.done) {
          followerRef.current = null;
          setManualDriving(false);
        }
      }

      if (!point) return;
      seqRef.current += 1;
      setSentCount((c) => c + 1);
      rt.emitVolatile("driver.location.update", {
        v: 1,
        deviceSessionId: dState.deviceSessionId,
        points: [
          {
            seq: seqRef.current,
            lat: point.lat,
            lon: point.lon,
            accuracyM: point.accuracyM ?? 12,
            speedMps,
            headingDeg,
            deviceTs: new Date().toISOString(),
            source: manualDriving ? "manual" : "gps",
          },
        ],
      });
    }, intervalMs);

    return () => window.clearInterval(timer);
  }, [isOnline, dState?.deviceSessionId, dState?.sendIntervalMs, manualDriving, rt, setManualLocation]);

  function handleStartShift() {
    const pos = loc ?? { lat: 41.3111, lon: 69.2797, accuracyM: 10 };
    if (!loc) setManualLocation(pos.lat, pos.lon, pos.accuracyM);
    startShift.mutate({
      vehicleId: vehicle?.id,
      location: {
        lat: pos.lat,
        lon: pos.lon,
        accuracyM: pos.accuracyM ?? 10,
        deviceTs: new Date().toISOString(),
      },
    });
  }

  async function handleStartManualDrive() {
    if (manualDriving) {
      setManualDriving(false);
      followerRef.current = null;
      return;
    }
    const start = loc ?? { lat: 41.3111, lon: 69.2797 };
    const dest = Math.abs(start.lat - 41.3266) > 0.01 ? { lat: 41.3266, lon: 69.2367 } : { lat: 41.2995, lon: 69.2401 };
    try {
      const route = await apiRequest("/api/v1/routing/route", {
        method: "POST",
        body: { pickup: start, dropoff: dest, alternatives: false, steps: false, approach: "unrestricted" },
        schema: RouteResponse,
      });
      const poly = route.routes[0]?.polyline6;
      if (!poly) return;
      followerRef.current = RouteFollower.fromPolyline6(poly);
      setManualDriving(true);
      pushToast({ kind: "info", title: "Ручное вождение по маршруту OSRM запущено" });
    } catch (err) {
      pushToast({ kind: "error", title: "Не удалось построить маршрут", detail: (err as Error).message });
    }
  }

  return (
    <div className="list">
      {vehicle && (
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <span>
            <span className="plate">{vehicle.plateDisplay}</span> {vehicle.make} {vehicle.model}
          </span>
          <span className={`badge ${status === "online" ? "badge--ok" : ""}`}>
            {DRIVER_STATUS_LABELS[status] ?? status} · {vehicle.vehicleClass}
          </span>
        </div>
      )}

      {balanceQuery.data && (
        <div className="row card" style={{ padding: "8px 12px", gap: 8, flexWrap: "wrap" }}>
          <div style={{ fontSize: "var(--text-xs)" }}>
            <strong>Баланс:</strong>{" "}
            <span className="mono">
              {formatMoneyMinor(balanceQuery.data.availableToPayoutMinor, balanceQuery.data.currency)}
            </span>{" "}
            · рейтинг <strong>★ {balanceQuery.data.rating.bayesAvg.toFixed(2)}</strong> (
            {balanceQuery.data.rating.count})
          </div>
          {balanceQuery.data.availableToPayoutMinor >= 500_000 && (
            <button
              type="button"
              className="btn"
              disabled={createPayout.isPending}
              onClick={() =>
                createPayout.mutate({
                  amountMinor: balanceQuery.data?.availableToPayoutMinor ?? 500_000,
                  idempotencyKey: crypto.randomUUID(),
                })
              }
            >
              {createPayout.isPending ? "Выводим…" : "Вывести баланс"}
            </button>
          )}
        </div>
      )}

      {status === "stale" && (
        <div className="alert alert--warn">
          Сервер не получал GPS больше 30 с — машина скрыта от пассажиров. Обновите позицию или включите ручное
          вождение.
        </div>
      )}

      {currentOfferQuery.data?.offer && <DriverOfferOverlay offer={currentOfferQuery.data.offer} />}

      {activeOrderQuery.data?.order && (
        <div className="card list" style={{ gap: 8 }}>
          <div className="row">
            <strong>Текущий заказ · {activeOrderQuery.data.order.status}</strong>
            <span className="pill-badge mono">v{activeOrderQuery.data.order.version}</span>
          </div>
          <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
            A: {activeOrderQuery.data.order.pickup.title ?? "точка подачи"}
            {activeOrderQuery.data.order.pickup.entrance
              ? ` (подъезд ${activeOrderQuery.data.order.pickup.entrance})`
              : ""}
            <br />
            B: {activeOrderQuery.data.order.dropoff.title ?? "точка назначения"}
          </div>
          {driverTripSnap.data?.route?.steps[0] && (
            <div className="alert" style={{ padding: "6px 10px", fontSize: "var(--text-xs)" }}>
              <strong>Навигация ({driverTripSnap.data.route.leg}):</strong>{" "}
              {driverTripSnap.data.route.steps[0].instruction} ({driverTripSnap.data.route.steps[0].distanceM} м)
            </div>
          )}
          <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
            {activeOrderQuery.data.order.status === "driver_assigned" && (
              <>
                <button
                  type="button"
                  className="btn btn--accent"
                  disabled={orderAction.isPending}
                  onClick={() =>
                    orderAction.mutate({
                      orderId: activeOrderQuery.data?.order?.id ?? "",
                      action: "arrive",
                      body: {
                        location: loc ? { lat: loc.lat, lon: loc.lon, accuracyM: loc.accuracyM } : undefined,
                      },
                    })
                  }
                >
                  На месте
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={orderAction.isPending}
                  onClick={() =>
                    orderAction.mutate({
                      orderId: activeOrderQuery.data?.order?.id ?? "",
                      action: "cancel",
                      body: { reason: "car_problem" },
                    })
                  }
                >
                  Отказаться
                </button>
              </>
            )}
            {activeOrderQuery.data.order.status === "driver_arrived" && (
              <>
                {driverTripSnap.data?.pinEnabled && (
                  <input
                    className="input mono"
                    style={{ width: 96 }}
                    placeholder="PIN (4 ц.)"
                    maxLength={4}
                    value={pinInput}
                    onChange={(e) => setPinInput(e.target.value.replace(/\D/g, "").slice(0, 4))}
                  />
                )}
                <button
                  type="button"
                  className="btn btn--accent"
                  disabled={orderAction.isPending}
                  onClick={() =>
                    orderAction.mutate({
                      orderId: activeOrderQuery.data?.order?.id ?? "",
                      action: "start",
                      body: pinInput.length === 4 ? { pin: pinInput } : {},
                    })
                  }
                >
                  Начать поездку
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={orderAction.isPending}
                  onClick={() =>
                    orderAction.mutate({
                      orderId: activeOrderQuery.data?.order?.id ?? "",
                      action: "no-show",
                    })
                  }
                >
                  Не вышел (5 мин)
                </button>
              </>
            )}
            {activeOrderQuery.data.order.status === "in_progress" && (
              <button
                type="button"
                className="btn btn--accent"
                disabled={orderAction.isPending}
                onClick={() =>
                  orderAction.mutate({
                    orderId: activeOrderQuery.data?.order?.id ?? "",
                    action: "complete",
                    body: {
                      location: loc ? { lat: loc.lat, lon: loc.lon, accuracyM: loc.accuracyM } : undefined,
                    },
                  })
                }
              >
                Завершить поездку
              </button>
            )}
          </div>
          <TripChatBox orderId={activeOrderQuery.data.order.id} viewerRole="driver" />
        </div>
      )}

      {!isOnline ? (
        <button
          type="button"
          className="btn btn--accent"
          style={{ justifyContent: "center", padding: 14 }}
          disabled={startShift.isPending}
          onClick={handleStartShift}
        >
          {startShift.isPending ? "Выхожу на линию…" : "Выйти на линию"}
        </button>
      ) : (
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          {status === "paused" ? (
            <button
              type="button"
              className="btn btn--accent"
              style={{ flex: 1 }}
              disabled={resumeShift.isPending}
              onClick={() => resumeShift.mutate()}
            >
              Продолжить
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              style={{ flex: 1 }}
              disabled={pauseShift.isPending}
              onClick={() => pauseShift.mutate()}
            >
              Перерыв
            </button>
          )}
          <button
            type="button"
            className="btn"
            style={{ flex: 1 }}
            disabled={endShift.isPending}
            onClick={() => {
              setManualDriving(false);
              endShift.mutate();
            }}
          >
            Уйти с линии
          </button>
          <button
            type="button"
            className="btn"
            disabled={takeover.isPending}
            onClick={() => takeover.mutate()}
            title="Перехватить активную смену на эту вкладку"
          >
            Перехватить
          </button>
        </div>
      )}

      {isOnline && (
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <button
            type="button"
            className={`btn ${manualDriving ? "btn--accent" : ""}`}
            onClick={handleStartManualDrive}
          >
            {manualDriving ? "⏹ Остановить автопоездку (dev)" : "🚗 Поехать по маршруту OSRM (dev)"}
          </button>
          <span className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
            точек отправлено: {sentCount} · интервал {Math.round((dState?.sendIntervalMs ?? 3000) / 1000)} с
          </span>
        </div>
      )}

      <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
        {!loc
          ? "Позиция неизвестна — разреши геолокацию, Alt+клик по карте или нажми «Выйти на линию» (центр Ташкента)"
          : zone
            ? `Зона «${zone.properties.name}» · ${loc.lat.toFixed(4)}, ${loc.lon.toFixed(4)}`
            : "Ты вне зоны обслуживания — заказов здесь не будет"}
      </div>
    </div>
  );
}

/** Экран водителя: тёмная карта всегда (меньше слепит ночью). */
export function DriverScreen() {
  const areas = useServiceAreas().data?.features ?? [];
  return (
    <RoleLayout screen="driver" fullBleed>
      <MapScreen cameraKey="driver" theme="dark">
        <GeolocationWatcher />
        <ServiceAreaLayer areas={areas} />
        <MyLocationLayer />
        <MapControls />
        <GeoBanner />
        <BottomSheet>
          <DriverSheet />
        </BottomSheet>
      </MapScreen>
    </RoleLayout>
  );
}
