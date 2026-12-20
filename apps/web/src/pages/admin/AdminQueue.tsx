import type { BroadcastAudience, DriverProfileStatus, SystemNoticeLevel } from "@taxi/contracts";
import { useState } from "react";
import { Link } from "react-router";
import { useAdminQueue } from "../../api/identity";
import { useAdminRealtimeStats, useAdminSendNotice } from "../../api/realtime";
import { RoleLayout } from "../../components/RoleLayout";
import { STATUS_LABELS } from "../driver/labels";

const TABS: DriverProfileStatus[] = ["pending_review", "approved", "suspended", "rejected", "draft"];

/** Очередь заявок водителей + реалтайм-мониторинг подключений и системная рассылка (Фазы 4–5). */
export function AdminQueue() {
  const [status, setStatus] = useState<DriverProfileStatus>("pending_review");
  const [audience, setAudience] = useState<BroadcastAudience>("drivers");
  const [level, setLevel] = useState<SystemNoticeLevel>("info");
  const [noticeText, setNoticeText] = useState("");

  const queue = useAdminQueue(status);
  const stats = useAdminRealtimeStats(true);
  const sendNotice = useAdminSendNotice();
  const items = queue.data?.pages.flatMap((p) => p.items) ?? [];

  function handleSendNotice(e: React.FormEvent) {
    e.preventDefault();
    if (!noticeText.trim()) return;
    sendNotice.mutate({ audience, level, text: noticeText.trim() }, { onSuccess: () => setNoticeText("") });
  }

  return (
    <RoleLayout screen="admin">
      <div className="grid" style={{ marginBottom: "var(--space-4)" }}>
        <div className="card list">
          <div className="row">
            <strong>Кто онлайн (WebSocket presence)</strong>
            <button type="button" className="btn" onClick={() => stats.refetch()}>
              Обновить
            </button>
          </div>
          {stats.data ? (
            <>
              <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-start", gap: 8 }}>
                <span className="pill-badge pill-badge--ok mono">Пассажиры: {stats.data.online.passenger}</span>
                <span className="pill-badge pill-badge--ok mono">Водители: {stats.data.online.driver}</span>
                <span className="pill-badge mono">Админы: {stats.data.online.admin}</span>
              </div>
              <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
                Инстансы: {stats.data.instances.map((inst) => `${inst.id} (${inst.sockets} сок.)`).join(" · ") || "—"}
              </div>
              {stats.data.onlineUsers.length > 0 && (
                <div className="list" style={{ maxHeight: 140, overflowY: "auto", gap: 4 }}>
                  {stats.data.onlineUsers.map((u) => (
                    <div key={`${u.ns}-${u.userId}`} className="row" style={{ fontSize: "var(--text-xs)" }}>
                      <span className="mono">
                        /{u.ns} · {u.userId.slice(0, 13)}…
                      </span>
                      <span className="muted mono">вкладок: {u.connections}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <span className="muted">Загружаю статистику сокетов…</span>
          )}
        </div>

        <form className="card list" onSubmit={handleSendNotice}>
          <strong>Системная рассылка (system.notice)</strong>
          <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
            <select
              className="input"
              style={{ flex: 1, minWidth: 140 }}
              value={audience}
              onChange={(e) => setAudience(e.target.value as BroadcastAudience)}
              aria-label="Получатели рассылки"
            >
              <option value="drivers">Водителям</option>
              <option value="passengers">Пассажирам</option>
              <option value="all">Всем пользователям</option>
            </select>
            <select
              className="input"
              style={{ width: 140 }}
              value={level}
              onChange={(e) => setLevel(e.target.value as SystemNoticeLevel)}
              aria-label="Уровень сообщения"
            >
              <option value="info">Инфо</option>
              <option value="warning">Важное</option>
            </select>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <input
              type="text"
              className="input"
              placeholder="Текст уведомления для активных вкладок…"
              value={noticeText}
              onChange={(e) => setNoticeText(e.target.value)}
              maxLength={500}
            />
            <button type="submit" className="btn btn--accent" disabled={sendNotice.isPending || !noticeText.trim()}>
              {sendNotice.isPending ? "Шлю…" : "Отправить"}
            </button>
          </div>
        </form>
      </div>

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
