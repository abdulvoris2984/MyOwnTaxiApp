import { useQueryClient } from "@tanstack/react-query";
import type { CreateQuotesResponse, OrderDto, QuoteOption, SavedPlace } from "@taxi/contracts";
import { distanceMeters } from "@taxi/geo";
import { useMachine } from "@xstate/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuotesQuery, useReverseGeocode, useSavedPlaces, useServiceAreas } from "../api/hooks";
import { useActivePassengerOrder, useCreateOrder } from "../api/orders";
import { ActiveOrderCard } from "../components/ActiveOrderCard";
import { AddressSearchModal } from "../components/AddressSearchModal";
import { PinPickerOverlay } from "../components/PinPickerSheet";
import { RoleLayout } from "../components/RoleLayout";
import { SavedPlacesModal } from "../components/SavedPlacesModal";
import { TariffCards } from "../components/TariffCards";
import { orderFlowMachine } from "../machines/orderFlow";
import { BottomSheet } from "../map/BottomSheet";
import { MyLocationLayer } from "../map/layers/MyLocationLayer";
import { NearbyCarsLayer } from "../map/layers/NearbyCarsLayer";
import { RouteLayer } from "../map/layers/RouteLayer";
import { ServiceAreaLayer } from "../map/layers/ServiceAreaLayer";
import { TripPointsLayer } from "../map/layers/TripPointsLayer";
import { MapControls } from "../map/MapControls";
import { GeoBanner, GeolocationWatcher, MapScreen } from "../map/MapScreen";
import { findZone } from "../map/zone";
import { useRealtimeEvent } from "../realtime/RealtimeProvider";
import { useAppStore } from "../stores/app";
import { useMapStore } from "../stores/map";
import { type DraftPoint, useTripDraftStore } from "../stores/trip-draft";

const POOR_GPS_ACCURACY_M = 100;
const MIN_TRIP_DISTANCE_M = 100;

/**
 * Автозаполнение «Откуда» по текущей геопозиции:
 * если точность GPS хуже 100 м (например, вышка/IP на десктопе ±500 м), НЕ подставляем уверенный дом —
 * просим уточнить место подачи пином на карте (§2.1-F).
 */
function GpsPickupAutofill() {
  const myLocation = useMapStore((s) => s.myLocation);
  const pickup = useTripDraftStore((s) => s.pickup);
  const setPickup = useTripDraftStore((s) => s.setPickup);
  const autoFilledKeyRef = useRef<string | null>(null);

  const goodLocation =
    myLocation && myLocation.accuracyM <= POOR_GPS_ACCURACY_M ? { lat: myLocation.lat, lon: myLocation.lon } : null;

  const reverse = useReverseGeocode(goodLocation, {
    enabled: Boolean(goodLocation) && (!pickup || pickup.source === "gps"),
  });

  useEffect(() => {
    if (!goodLocation || !reverse.data) return;
    if (pickup && pickup.source !== "gps") return;

    const key = `${goodLocation.lat.toFixed(5)},${goodLocation.lon.toFixed(5)}`;
    if (autoFilledKeyRef.current === key) return;
    autoFilledKeyRef.current = key;

    const item = reverse.data.item;
    if (!item?.inServiceArea) return;

    setPickup({
      source: "gps",
      title: item.precision === "house" ? item.title : `${item.title} (уточните подъезд)`,
      subtitle: item.subtitle,
      precision: item.precision,
      location: item.location,
      userPoint: goodLocation,
      providerRef: item.providerRef,
      inServiceArea: item.inServiceArea,
    });
  }, [goodLocation, reverse.data, pickup, setPickup]);

  return null;
}

function LocationStatus() {
  const loc = useMapStore((s) => s.myLocation);
  const center = useMapStore((s) => s.center);
  const setManualLocation = useMapStore((s) => s.setManualLocation);
  const setPickup = useTripDraftStore((s) => s.setPickup);
  const openPin = useTripDraftStore((s) => s.openPin);

  const poorAccuracy = Boolean(loc && loc.accuracyM > POOR_GPS_ACCURACY_M);

  function simulatePoorGps() {
    const pt = center ?? { lat: 41.3111, lon: 69.2797 };
    setManualLocation(pt.lat, pt.lon, 500);
    setPickup(null);
  }

  return (
    <div className="list" style={{ gap: 6 }}>
      {poorAccuracy && loc && (
        <div className="alert alert--warn">
          <div>
            <strong>Низкая точность геопозиции (±{Math.round(loc.accuracyM)} м)</strong> — уточните место подачи.
          </div>
          <button type="button" className="btn" style={{ marginTop: 6 }} onClick={() => openPin("pickup")}>
            📍 Уточнить место подачи на карте
          </button>
        </div>
      )}
      <div className="row" style={{ flexWrap: "wrap" }}>
        <span className="muted">
          {!loc
            ? "Геопозиция не задана (Alt+клик по карте)"
            : `${loc.source === "manual" ? "Dev-позиция" : "GPS"} · ±${Math.round(loc.accuracyM)} м`}
        </span>
        <button
          type="button"
          className="link-btn muted"
          onClick={simulatePoorGps}
          title="Проверка DoD: имитация плохой точности GPS (accuracyM = 500)"
        >
          Тест плохого GPS (±500 м)
        </button>
      </div>
    </div>
  );
}

function PassengerSheet({
  activeOrder,
  onOrderOption,
  orderPending,
  orderError,
  onNewTrip,
  quotes,
  quotesLoading,
  quotesFetching,
  quotesError,
  onRefreshQuotes,
}: {
  activeOrder: OrderDto | null;
  onOrderOption: (option: QuoteOption) => void;
  orderPending: boolean;
  orderError: string | null;
  onNewTrip: () => void;
  quotes: CreateQuotesResponse | undefined;
  quotesLoading: boolean;
  quotesFetching: boolean;
  quotesError: Error | null;
  onRefreshQuotes: () => void;
}) {
  const areas = useServiceAreas().data?.features ?? [];
  const saved = useSavedPlaces().data?.items ?? [];
  const pickup = useTripDraftStore((s) => s.pickup);
  const dropoff = useTripDraftStore((s) => s.dropoff);
  const setPickup = useTripDraftStore((s) => s.setPickup);
  const setDropoff = useTripDraftStore((s) => s.setDropoff);
  const swapPoints = useTripDraftStore((s) => s.swapPoints);
  const openSearch = useTripDraftStore((s) => s.openSearch);
  const openPin = useTripDraftStore((s) => s.openPin);
  const openPlacesManager = useTripDraftStore((s) => s.openPlacesManager);

  const home = saved.find((s) => s.kind === "home");
  const work = saved.find((s) => s.kind === "work");

  if (activeOrder) {
    return (
      <div className="list">
        <ActiveOrderCard order={activeOrder} onNewTrip={onNewTrip} />
        <LocationStatus />
      </div>
    );
  }

  const tripDistanceM = pickup && dropoff ? distanceMeters(pickup.location, dropoff.location) : null;
  const tooClose = tripDistanceM !== null && tripDistanceM < MIN_TRIP_DISTANCE_M;
  const pickupOutOfZone = Boolean(pickup && !pickup.inServiceArea);

  function applySavedQuick(place: SavedPlace) {
    const inArea = areas.length === 0 ? true : Boolean(findZone(areas, place.location.lat, place.location.lon));
    const draft: DraftPoint = {
      source: "saved",
      title: place.title,
      subtitle: place.subtitle,
      precision: "house",
      location: place.location,
      placeId: place.placeId,
      providerRef: place.placeId ? `place:${place.placeId}` : `saved:${place.id}`,
      inServiceArea: inArea,
      entrance: place.entrance,
      driverComment: place.driverComment,
    };
    if (pickup) {
      setDropoff(draft);
    } else if (inArea) {
      setPickup(draft);
    } else {
      setDropoff(draft);
    }
  }

  return (
    <div className="list">
      <h2 style={{ margin: 0, fontSize: "var(--text-lg)" }}>Куда едем?</h2>

      {/* Поля «Откуда» и «Куда» */}
      <div className="route-fields">
        <div className="route-fields__inputs">
          <div className="address-field">
            <span className="address-field__dot address-field__dot--a" aria-hidden>
              A
            </span>
            <button
              type="button"
              className="address-field__btn"
              onClick={() => openSearch("pickup")}
              aria-label="Выбрать адрес подачи (Откуда)"
            >
              <span className="address-field__label">Откуда</span>
              <span className={pickup ? "address-field__value" : "address-field__placeholder"}>
                {pickup ? pickup.title : "Укажите адрес подачи"}
              </span>
              {pickup?.entrance && <span className="muted">подъезд {pickup.entrance}</span>}
            </button>
            <button
              type="button"
              className="address-field__pin"
              onClick={() => openPin("pickup")}
              title="Указать точку подачи на карте"
              aria-label="Указать точку подачи на карте"
            >
              Карта
            </button>
          </div>

          <div className="address-field">
            <span className="address-field__dot address-field__dot--b" aria-hidden>
              B
            </span>
            <button
              type="button"
              className="address-field__btn"
              onClick={() => openSearch("dropoff")}
              aria-label="Выбрать адрес назначения (Куда)"
            >
              <span className="address-field__label">Куда</span>
              <span className={dropoff ? "address-field__value" : "address-field__placeholder"}>
                {dropoff ? dropoff.title : "Куда поедем?"}
              </span>
            </button>
            <button
              type="button"
              className="address-field__pin"
              onClick={() => openPin("dropoff")}
              title="Указать точку назначения на карте"
              aria-label="Указать точку назначения на карте"
            >
              Карта
            </button>
          </div>
        </div>

        {(pickup || dropoff) && (
          <button
            type="button"
            className="route-fields__swap"
            onClick={swapPoints}
            title="Поменять Откуда и Куда местами"
            aria-label="Поменять Откуда и Куда местами"
          >
            ⇅
          </button>
        )}
      </div>

      {/* Быстрые чипы «Дом», «Работа», «Мои места» */}
      <div className="quick-chips">
        <button type="button" className="btn" onClick={() => (home ? applySavedQuick(home) : openPlacesManager())}>
          🏠 {home ? "Дом" : "Добавить Дом"}
        </button>
        <button type="button" className="btn" onClick={() => (work ? applySavedQuick(work) : openPlacesManager())}>
          💼 {work ? "Работа" : "Добавить Работу"}
        </button>
        <button type="button" className="btn" onClick={openPlacesManager}>
          ⭐ Мои места ({saved.length})
        </button>
      </div>

      {pickupOutOfZone && (
        <div className="alert alert--danger">
          Точка подачи находится вне зоны обслуживания Ташкента — перенесите точку A внутрь города.
        </div>
      )}

      {tooClose && (
        <div className="alert alert--warn">
          Слишком близко для поездки ({tripDistanceM} м — меньше 100 м между подачей и назначением).
        </div>
      )}

      {quotesLoading && !tooClose && !pickupOutOfZone && (
        <div className="skeleton-list" aria-busy="true">
          <div className="skeleton-row" />
        </div>
      )}

      {quotesError && !tooClose && !pickupOutOfZone && (
        <div className="alert alert--danger">
          <div>{quotesError.message}</div>
          <button type="button" className="btn" style={{ marginTop: 6 }} onClick={onRefreshQuotes}>
            Повторить расчёт
          </button>
        </div>
      )}

      {orderError && <div className="alert alert--danger">{orderError}</div>}

      {quotes && !tooClose && !pickupOutOfZone && (
        <TariffCards
          quotes={quotes}
          isFetching={quotesFetching}
          onRequestRefresh={onRefreshQuotes}
          onOrder={onOrderOption}
          orderPending={orderPending}
        />
      )}

      <LocationStatus />
    </div>
  );
}

function PassengerScreenInner() {
  const theme = useAppStore((s) => s.theme);
  const qc = useQueryClient();
  const areas = useServiceAreas().data?.features ?? [];
  const pickup = useTripDraftStore((s) => s.pickup);
  const dropoff = useTripDraftStore((s) => s.dropoff);
  const mode = useTripDraftStore((s) => s.mode);
  const activeField = useTripDraftStore((s) => s.activeField);
  const selectedRouteId = useTripDraftStore((s) => s.selectedRouteId);
  const setSelectedRouteId = useTripDraftStore((s) => s.setSelectedRouteId);

  const [orderState, sendOrder] = useMachine(orderFlowMachine);
  const activeOrderQuery = useActivePassengerOrder();
  const createOrder = useCreateOrder();

  useEffect(() => {
    const serverOrder = activeOrderQuery.data?.order ?? null;
    if (serverOrder) {
      sendOrder({ type: "SYNC", order: serverOrder });
      return;
    }
    if (
      activeOrderQuery.data &&
      orderState.context.order &&
      orderState.context.order.status !== "completed" &&
      orderState.context.order.status !== "cancelled" &&
      orderState.context.order.status !== "no_drivers_found"
    ) {
      sendOrder({ type: "SYNC", order: null });
    }
  }, [activeOrderQuery.data, orderState.context.order, sendOrder]);

  useRealtimeEvent("order.status.changed", (raw) => {
    const payload = raw as {
      orderId?: string;
      version?: number;
      status?: OrderDto["status"];
      driver?: OrderDto["driver"];
      vehicle?: OrderDto["vehicle"];
    };
    const current = orderState.context.order;
    if (current && payload.orderId === current.id && payload.status && typeof payload.version === "number") {
      sendOrder({
        type: "SERVER_EVENT",
        order: {
          ...current,
          status: payload.status,
          version: payload.version,
          ...(payload.driver ? { driver: payload.driver } : {}),
          ...(payload.vehicle ? { vehicle: payload.vehicle } : {}),
        },
      });
    }
    void qc.invalidateQueries({ queryKey: ["orders", "active"] });
    void qc.invalidateQueries({ queryKey: ["orders", "history"] });
  });

  const handleOrderOption = useCallback(
    (option: QuoteOption) => {
      sendOrder({ type: "BEGIN_CREATE" });
      createOrder.mutate(
        {
          idempotencyKey: orderState.context.idempotencyKey,
          body: {
            quoteId: option.quoteId,
            pickupEntrance: pickup?.entrance ?? undefined,
            pickupComment: pickup?.driverComment ?? undefined,
            paymentMethod: "cash",
            surgeConfirmed: Boolean(option.surge?.requiresConfirmation),
          },
        },
        {
          onSuccess: (res) => {
            sendOrder({ type: "SYNC", order: res.order });
          },
          onError: (err) => {
            sendOrder({ type: "CREATE_FAILED", error: err.message });
          },
        },
      );
    },
    [createOrder, orderState.context.idempotencyKey, pickup, sendOrder],
  );

  const handleNewTrip = useCallback(() => {
    sendOrder({ type: "RESET" });
    void qc.invalidateQueries({ queryKey: ["orders", "active"] });
  }, [qc, sendOrder]);

  const activeOrder = orderState.context.order;

  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const requestRefresh = useCallback(() => setRefreshEpoch((n) => n + 1), []);

  const canQuote = Boolean(
    !activeOrder &&
      pickup &&
      dropoff &&
      pickup.inServiceArea &&
      distanceMeters(pickup.location, dropoff.location) >= MIN_TRIP_DISTANCE_M,
  );

  const quotesQuery = useQuotesQuery({
    pickup: pickup ? { ...pickup.location, title: pickup.title } : null,
    dropoff: dropoff ? { ...dropoff.location, title: dropoff.title } : null,
    routeId: selectedRouteId,
    enabled: canQuote,
    refreshEpoch,
  });

  const activeQuotes = canQuote ? quotesQuery.data : undefined;
  const isApprox = Boolean(activeQuotes?.options[0]?.approximate);

  return (
    <MapScreen cameraKey="passenger" theme={theme}>
      <GeolocationWatcher />
      <GpsPickupAutofill />
      <ServiceAreaLayer areas={areas} />
      <NearbyCarsLayer />
      <RouteLayer
        route={activeQuotes?.route ?? null}
        approximate={isApprox}
        userPickup={pickup?.userPoint ?? pickup?.location ?? null}
        userDropoff={dropoff?.userPoint ?? dropoff?.location ?? null}
        fitToRoute={mode === "idle" && Boolean(activeQuotes)}
        onSelectAlternative={setSelectedRouteId}
      />
      <MyLocationLayer />
      <TripPointsLayer pickup={pickup} dropoff={dropoff} fitWhenBoth={mode === "idle" && !activeQuotes} />
      <MapControls />
      <GeoBanner />

      {mode === "pin" && activeField ? (
        <PinPickerOverlay field={activeField} areas={areas} />
      ) : (
        <BottomSheet initialSnap={activeQuotes || activeOrder ? 1 : 1}>
          <PassengerSheet
            activeOrder={activeOrder}
            onOrderOption={handleOrderOption}
            orderPending={createOrder.isPending || orderState.matches("creatingOrder")}
            orderError={orderState.context.error}
            onNewTrip={handleNewTrip}
            quotes={activeQuotes}
            quotesLoading={canQuote && quotesQuery.isLoading}
            quotesFetching={quotesQuery.isFetching}
            quotesError={canQuote && quotesQuery.error instanceof Error ? quotesQuery.error : null}
            onRefreshQuotes={requestRefresh}
          />
        </BottomSheet>
      )}

      {mode === "search" && activeField && <AddressSearchModal field={activeField} areas={areas} />}
      {mode === "places" && <SavedPlacesModal />}
    </MapScreen>
  );
}

export function PassengerScreen() {
  return (
    <RoleLayout screen="passenger" fullBleed>
      <PassengerScreenInner />
    </RoleLayout>
  );
}
