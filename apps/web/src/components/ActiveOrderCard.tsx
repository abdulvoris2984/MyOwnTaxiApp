import type { CancelReason, OrderDto } from "@taxi/contracts";
import { useState } from "react";
import { CANCEL_REASON_LABELS, useCancelPassengerOrder } from "../api/orders";
import { useCreateShareLink, useRevokeShareLink, useTripSnapshot } from "../api/trip";
import { formatDistanceKm, formatDurationEta, formatMoneyMinor } from "../lib/money";
import { useRealtimeEvent } from "../realtime/RealtimeProvider";
import { useToasts } from "../stores/toasts";
import { TripChatBox } from "./TripChatBox";
import { TripSummaryReceiptCard } from "./TripSummaryReceiptCard";

const STATUS_TITLES: Record<OrderDto["status"], string> = {
  searching: "Ищем ближайшую машину…",
  driver_assigned: "Водитель едет к вам",
  driver_arrived: "Водитель на месте — выходите",
  in_progress: "Вы в пути",
  completed: "Поездка завершена",
  cancelled: "Заказ отменён",
  no_drivers_found: "Свободных машин не нашлось",
};

/** Карточка активного заказа пассажира с пессимистичной отменой («Отменяем…» до подтверждения сервера). */
export function ActiveOrderCard({ order, onNewTrip }: { order: OrderDto; onNewTrip: () => void }) {
  const cancel = useCancelPassengerOrder();
  const pushToast = useToasts((s) => s.push);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [reason, setReason] = useState<CancelReason>("changed_plans");
  const [searchProgress, setSearchProgress] = useState<{ round: number; radiusM: number } | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const hasDriver =
    order.status === "driver_assigned" ||
    order.status === "driver_arrived" ||
    order.status === "in_progress" ||
    order.status === "completed";
  const tripSnap = useTripSnapshot(order.id, hasDriver);
  const createShare = useCreateShareLink(order.id);
  const revokeShare = useRevokeShareLink(order.id);

  useRealtimeEvent("order.search.progress", (raw) => {
    const p = raw as { orderId?: string; round?: number; radiusM?: number };
    if (p.orderId === order.id && typeof p.round === "number" && typeof p.radiusM === "number") {
      setSearchProgress({ round: p.round, radiusM: p.radiusM });
    }
  });

  useRealtimeEvent("trip.driver.approaching", (raw) => {
    const p = raw as { orderId?: string };
    if (p.orderId === order.id) {
      pushToast({ kind: "info", title: "Водитель подъезжает — будьте готовы выйти" });
    }
  });

  useRealtimeEvent("trip.route.updated", (raw) => {
    const p = raw as { orderId?: string };
    if (p.orderId === order.id) void tripSnap.refetch();
  });

  const canCancel =
    order.status === "searching" || order.status === "driver_assigned" || order.status === "driver_arrived";
  const isTerminal =
    order.status === "completed" || order.status === "cancelled" || order.status === "no_drivers_found";

  return (
    <div className="list" style={{ gap: 10 }}>
      <div className="row">
        <div>
          <h3 style={{ margin: 0 }}>{STATUS_TITLES[order.status]}</h3>
          <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
            заказ {order.id.slice(0, 8)} · v{order.version} · {formatMoneyMinor(order.priceMinor, order.currency)}
          </div>
        </div>
        <span className={`pill-badge ${order.status === "in_progress" ? "pill-badge--ok" : ""} mono`}>
          {order.status}
        </span>
      </div>

      {order.status === "searching" && searchProgress && (
        <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
          {searchProgress.round > 1
            ? `Расширяем поиск: раунд ${searchProgress.round}, радиус ${(searchProgress.radiusM / 1000).toFixed(1)} км`
            : `Ищем машину рядом: радиус ${(searchProgress.radiusM / 1000).toFixed(1)} км`}
        </div>
      )}

      {order.driver && order.vehicle && (
        <div className="card list" style={{ gap: 4 }}>
          <div className="row">
            <strong>{order.driver.firstName}</strong>
            <span className="plate">{order.vehicle.plateDisplay}</span>
          </div>
          <div className="muted">
            {order.vehicle.color} {order.vehicle.make} {order.vehicle.model} · класс {order.vehicleClass}
          </div>
          {tripSnap.data?.progress && (
            <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
              Осталось {formatDistanceKm(tripSnap.data.progress.remainingM)} · ETA ~
              {formatDurationEta(tripSnap.data.progress.etaS)}
              {tripSnap.data.progress.offRoute ? " · перестраиваем маршрут" : ""}
            </div>
          )}
          {tripSnap.data?.pin && (order.status === "driver_assigned" || order.status === "driver_arrived") && (
            <div className="row" style={{ marginTop: 4 }}>
              <span className="muted">PIN посадки:</span>
              <strong className="pill-badge pill-badge--ok mono" style={{ fontSize: "var(--text-md)" }}>
                {tripSnap.data.pin}
              </strong>
            </div>
          )}
          {tripSnap.data?.waiting && order.status === "driver_arrived" && (
            <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
              {tripSnap.data.waiting.paidS > 0
                ? `Платное ожидание: ${Math.ceil(tripSnap.data.waiting.paidS / 60)} мин (${formatMoneyMinor(tripSnap.data.waiting.ratePerMinMinor, order.currency)}/мин)`
                : `Бесплатное ожидание до ${new Date(tripSnap.data.waiting.freeEndsAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`}
            </div>
          )}
        </div>
      )}

      {hasDriver && !isTerminal && (
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          {!shareUrl ? (
            <button
              type="button"
              className="btn"
              disabled={createShare.isPending}
              onClick={() =>
                createShare.mutate(undefined, {
                  onSuccess: (s) => {
                    setShareUrl(s.url);
                    void navigator.clipboard?.writeText(s.url).catch(() => undefined);
                    pushToast({ kind: "info", title: "Ссылка на поездку создана и скопирована" });
                  },
                })
              }
            >
              🔗 Поделиться поездкой
            </button>
          ) : (
            <>
              <a href={shareUrl} target="_blank" rel="noreferrer" className="btn">
                Открыть /share
              </a>
              <button
                type="button"
                className="btn"
                onClick={() => revokeShare.mutate(undefined, { onSuccess: () => setShareUrl(null) })}
              >
                Отозвать ссылку
              </button>
            </>
          )}
        </div>
      )}

      {hasDriver && <TripChatBox orderId={order.id} viewerRole="passenger" />}

      <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
        <strong>A:</strong> {order.pickup.title ?? `${order.pickup.lat.toFixed(4)}, ${order.pickup.lon.toFixed(4)}`}
        <br />
        <strong>B:</strong> {order.dropoff.title ?? `${order.dropoff.lat.toFixed(4)}, ${order.dropoff.lon.toFixed(4)}`}
      </div>

      {canCancel && !confirmingCancel && (
        <button type="button" className="btn" onClick={() => setConfirmingCancel(true)}>
          Отменить заказ
        </button>
      )}

      {canCancel && confirmingCancel && (
        <div className="card list" style={{ gap: 8 }}>
          <select
            className="input"
            value={reason}
            onChange={(e) => setReason(e.target.value as CancelReason)}
            aria-label="Причина отмены"
          >
            {(["changed_plans", "driver_too_far", "wrong_car", "other"] as CancelReason[]).map((r) => (
              <option key={r} value={r}>
                {CANCEL_REASON_LABELS[r]}
              </option>
            ))}
          </select>
          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn--accent"
              style={{ flex: 1 }}
              disabled={cancel.isPending}
              onClick={() =>
                cancel.mutate(
                  { orderId: order.id, body: { reason, expectedVersion: order.version } },
                  { onSettled: () => setConfirmingCancel(false) },
                )
              }
            >
              {cancel.isPending ? "Отменяем…" : "Подтвердить отмену"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={cancel.isPending}
              onClick={() => setConfirmingCancel(false)}
            >
              Назад
            </button>
          </div>
        </div>
      )}

      {order.status === "completed" && <TripSummaryReceiptCard orderId={order.id} currency={order.currency} />}

      {isTerminal && (
        <button type="button" className="btn btn--accent" onClick={onNewTrip}>
          Заказать новую поездку
        </button>
      )}
    </div>
  );
}
