import { useState } from "react";
import { useMarkAllNotificationsRead, useMarkNotificationRead, useNotifications } from "../api/realtime";
import { useRealtime } from "../realtime/RealtimeProvider";
import { useAuthStore } from "../stores/auth";
import { useRealtimeStore } from "../stores/realtime";

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const authStatus = useAuthStore((s) => s.status);
  const rt = useRealtime();
  const ns = rt?.namespace ?? null;
  const unreadOverride = useRealtimeStore((s) => s.unreadOverride);

  const list = useNotifications(ns, authStatus === "authenticated");
  const markRead = useMarkNotificationRead(ns);
  const markAll = useMarkAllNotificationsRead(ns);

  if (authStatus !== "authenticated" || !ns) return null;

  const unread = unreadOverride ?? list.data?.unreadCount ?? 0;

  return (
    <div className="notif-wrap">
      <button
        type="button"
        className="notif-btn"
        aria-label={`Уведомления (${unread} непрочитанных)`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        🔔{unread > 0 && <span className="notif-badge">{unread > 99 ? "99+" : unread}</span>}
      </button>

      {open && (
        <div className="notif-popover card list" role="dialog" aria-label="Уведомления">
          <div className="row">
            <strong>Уведомления</strong>
            {unread > 0 && (
              <button
                type="button"
                className="btn"
                style={{ fontSize: "var(--text-xs)", padding: "4px 8px" }}
                disabled={markAll.isPending}
                onClick={() => markAll.mutate()}
              >
                Прочитать всё
              </button>
            )}
          </div>

          {list.isLoading && <span className="muted">Загружаю…</span>}
          {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
            <span className="muted">Пока нет уведомлений</span>
          )}

          <div className="list" style={{ maxHeight: 300, overflowY: "auto", gap: 6 }}>
            {list.data?.items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`notif-item ${item.readAt ? "" : "notif-item--unread"}`}
                onClick={() => {
                  if (!item.readAt) markRead.mutate(item.id);
                }}
              >
                <div className="row" style={{ gap: 8 }}>
                  <strong>{item.title}</strong>
                  <span className="muted" style={{ fontSize: 11 }}>
                    {new Date(item.createdAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: "var(--text-xs)", textAlign: "left" }}>
                  {item.body}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
