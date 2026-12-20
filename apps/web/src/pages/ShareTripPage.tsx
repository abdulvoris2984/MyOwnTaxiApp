import { useEffect } from "react";
import { useParams } from "react-router";
import { usePublicSharedTrip } from "../api/trip";
import { formatDistanceKm, formatDurationEta } from "../lib/money";

const STATUS_LABELS: Record<string, string> = {
  searching: "Ищем машину",
  driver_assigned: "Водитель едет к точке подачи",
  driver_arrived: "Водитель на месте",
  in_progress: "Поездка в пути",
  completed: "Поездка завершена",
  cancelled: "Заказ отменён",
  no_drivers_found: "Машины не найдены",
};

/** Публичная страница просмотра поездки по capability URL (`/share/:token`) без входа и без PII пассажира. */
export function ShareTripPage() {
  const { token } = useParams<{ token: string }>();
  const query = usePublicSharedTrip(token);

  useEffect(() => {
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.appendChild(meta);
    return () => {
      document.head.removeChild(meta);
    };
  }, []);

  const data = query.data;

  return (
    <main style={{ maxWidth: 560, margin: "24px auto", padding: "0 16px" }}>
      <div className="card list" style={{ gap: 12 }}>
        <div className="row">
          <h2 style={{ margin: 0 }}>Поездка в реальном времени</h2>
          <span className="pill-badge mono">share</span>
        </div>

        {query.isLoading && <div className="muted">Загружаю статус поездки…</div>}

        {query.isError && (
          <div className="alert alert--danger">
            Ссылка недействительна, отозвана пассажиром или срок её действия истёк.
          </div>
        )}

        {data && (
          <>
            <div className="row">
              <strong>{STATUS_LABELS[data.status] ?? data.status}</strong>
              {data.etaS !== null && (
                <span className="pill-badge pill-badge--ok mono">ETA ~{formatDurationEta(data.etaS)}</span>
              )}
            </div>

            {data.driver && data.vehicle && (
              <div className="card list" style={{ gap: 4 }}>
                <div className="row">
                  <strong>Водитель: {data.driver.firstName}</strong>
                  <span className="plate">{data.vehicle.plateDisplay}</span>
                </div>
                <div className="muted">
                  {data.vehicle.color} {data.vehicle.make} {data.vehicle.model}
                </div>
              </div>
            )}

            {data.position && (
              <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
                Координаты авто: {data.position.lat.toFixed(5)}, {data.position.lon.toFixed(5)} · курс{" "}
                {Math.round(data.position.bearing)}°
              </div>
            )}

            {data.route && (
              <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
                Активное плечо: {data.route.leg} · v{data.route.version} · {formatDistanceKm(data.route.distanceM)}
              </div>
            )}

            <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
              Данные пассажира скрыты. Обновляется автоматически каждые 5 с.
            </div>
          </>
        )}
      </div>
    </main>
  );
}
