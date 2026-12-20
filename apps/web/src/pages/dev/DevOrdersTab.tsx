import { useState } from "react";
import { useDevUsers } from "../../api/hooks";
import { useAdminOrders, useDevAssignOrder, useDevOutboxStats, useDevOutboxToggle } from "../../api/orders";
import { formatMoneyMinor } from "../../lib/money";

export function DevOrdersTab() {
  const orders = useAdminOrders(undefined, true);
  const outbox = useDevOutboxStats(true);
  const toggleOutbox = useDevOutboxToggle();
  const assign = useDevAssignOrder();
  const users = useDevUsers();

  const drivers = (users.data?.items ?? []).filter((u) => u.roles.includes("driver"));
  const [selectedDriver, setSelectedDriver] = useState("");
  const driverId = selectedDriver || drivers[0]?.id || "";

  return (
    <div className="list" style={{ marginTop: "var(--space-3)" }}>
      <div className="card list">
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <strong>Монитор Transactional Outbox</strong>
          {outbox.data && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <span className={`pill-badge ${outbox.data.paused ? "" : "pill-badge--ok"} mono`}>
                {outbox.data.paused ? "ПАУЗА" : "работает"} ({outbox.data.relayInstance})
              </span>
              <span className="pill-badge mono">в очереди: {outbox.data.pending}</span>
              <span className="pill-badge mono">опубликовано: {outbox.data.publishedTotal}</span>
              {outbox.data.oldestPendingAgeMs !== null && (
                <span className="pill-badge mono">возраст: {outbox.data.oldestPendingAgeMs} мс</span>
              )}
            </div>
          )}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="btn"
            disabled={toggleOutbox.isPending || outbox.data?.paused}
            onClick={() => toggleOutbox.mutate(true)}
          >
            Поставить outbox на паузу
          </button>
          <button
            type="button"
            className="btn btn--accent"
            disabled={toggleOutbox.isPending || !outbox.data?.paused}
            onClick={() => toggleOutbox.mutate(false)}
          >
            Снять паузу и доставить
          </button>
        </div>
      </div>

      <div className="card list">
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <strong>Живая таблица заказов и ручное назначение (Фаза 7)</strong>
          <select
            className="input"
            style={{ maxWidth: 260 }}
            value={driverId}
            onChange={(e) => setSelectedDriver(e.target.value)}
            aria-label="Водитель для ручного назначения"
          >
            {drivers.map((d) => (
              <option key={d.id} value={d.id}>
                {d.displayName ?? d.phoneMasked}
              </option>
            ))}
          </select>
        </div>

        {(orders.data?.items.length ?? 0) === 0 && <span className="muted">Заказов пока нет</span>}

        <div className="list" style={{ gap: 6 }}>
          {orders.data?.items.map((o) => (
            <div
              key={o.id}
              className="row"
              style={{ flexWrap: "wrap", gap: 8, padding: "6px 0", borderBottom: "1px solid var(--color-border)" }}
            >
              <div>
                <strong className="mono">{o.id.slice(0, 8)}</strong> ·{" "}
                <span className="pill-badge mono">
                  {o.status} (v{o.version})
                </span>{" "}
                · <span className="mono">{formatMoneyMinor(o.priceMinor, o.currency)}</span>
                <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
                  {o.pickup.title ?? "A"} → {o.dropoff.title ?? "B"}
                  {o.vehicle ? ` · ${o.vehicle.plateDisplay}` : ""}
                </div>
              </div>
              {o.status === "searching" && driverId && (
                <button
                  type="button"
                  className="btn btn--accent"
                  disabled={assign.isPending}
                  onClick={() => assign.mutate({ orderId: o.id, driverId })}
                >
                  Назначить водителя
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
