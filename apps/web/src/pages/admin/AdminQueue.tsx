import type { DriverProfileStatus } from "@taxi/contracts";
import { useState } from "react";
import { Link } from "react-router";
import { useAdminQueue } from "../../api/identity";
import { RoleLayout } from "../../components/RoleLayout";
import { STATUS_LABELS } from "../driver/labels";

const TABS: DriverProfileStatus[] = ["pending_review", "approved", "suspended", "rejected", "draft"];

/** Очередь заявок водителей. Пагинация курсором («Показать ещё»), автообновление раз в 10 с. */
export function AdminQueue() {
  const [status, setStatus] = useState<DriverProfileStatus>("pending_review");
  const queue = useAdminQueue(status);
  const items = queue.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <RoleLayout screen="admin">
      <h2 style={{ margin: 0 }}>Водители</h2>
      <div className="dev-tabs" role="tablist" aria-label="Статус заявок">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={status === t}
            className={`btn ${status === t ? "btn--accent" : ""}`}
            onClick={() => setStatus(t)}
          >
            {STATUS_LABELS[t]}
          </button>
        ))}
      </div>

      <div className="card list" style={{ marginTop: "var(--space-4)" }}>
        {queue.isLoading && <span className="muted">Загружаю…</span>}
        {queue.isError && <span className="form-error">{queue.error.message}</span>}
        {!queue.isLoading && items.length === 0 && (
          <span className="muted">Заявок со статусом «{STATUS_LABELS[status]}» нет</span>
        )}
        {items.map((d) => (
          <Link key={d.userId} to={`/admin/drivers/${d.userId}`} className="row queue-row">
            <div>
              <strong>
                {d.firstName} {d.lastName}
              </strong>
              <div className="muted">
                {d.phoneMasked} · документов: {d.documentsCount} · обновлено{" "}
                {new Date(d.updatedAt).toLocaleString("ru-RU")}
              </div>
            </div>
            <div style={{ textAlign: "right" }}>
              {d.vehicle ? (
                <>
                  <span className="plate">{d.vehicle.plateDisplay}</span>
                  <div className="muted">
                    {d.vehicle.make} {d.vehicle.model} · {d.vehicle.vehicleClass}
                  </div>
                </>
              ) : (
                <span className="muted">без машины</span>
              )}
            </div>
          </Link>
        ))}
        {queue.hasNextPage && (
          <button
            type="button"
            className="btn"
            disabled={queue.isFetchingNextPage}
            onClick={() => queue.fetchNextPage()}
          >
            {queue.isFetchingNextPage ? "Загружаю…" : "Показать ещё"}
          </button>
        )}
      </div>
    </RoleLayout>
  );
}
