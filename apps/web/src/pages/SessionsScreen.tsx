import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { useRevokeOthers, useRevokeSession, useSessions } from "../api/identity";
import { logout } from "../auth/session";
import { RoleLayout } from "../components/RoleLayout";
import { hostRole } from "../lib/hosts";
import { toastError } from "../stores/toasts";

const fmt = (iso: string) => new Date(iso).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });

/** «Мои устройства»: активные сессии пользователя — выйти на одном или на всех остальных. */
export function SessionsScreen() {
  const sessions = useSessions();
  const revoke = useRevokeSession();
  const revokeOthers = useRevokeOthers();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const items = sessions.data?.items ?? [];

  return (
    <RoleLayout screen={hostRole() ?? "dev"}>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0 }}>Мои устройства</h2>
          <div className="muted">Каждая вкладка роли (свой поддомен) — отдельная сессия со своим refresh-cookie</div>
        </div>
        <button
          type="button"
          className="btn"
          disabled={items.length < 2 || revokeOthers.isPending}
          onClick={() => revokeOthers.mutate(undefined, { onError: (e) => toastError(e) })}
        >
          Выйти на всех остальных
        </button>
      </div>

      <div className="card list" style={{ marginTop: "var(--space-4)" }}>
        {sessions.isLoading && <span className="muted">Загружаю…</span>}
        {items.map((s) => (
          <div key={s.id} className="row session-row">
            <div>
              <strong>{s.deviceName ?? "Неизвестное устройство"}</strong>{" "}
              {s.current && <span className="badge badge--ok">это устройство</span>}
              <div className="muted">
                вход {fmt(s.createdAt)} · активность {fmt(s.lastSeenAt)}
                {s.ip ? ` · IP ${s.ip}` : ""}
              </div>
            </div>
            <button
              type="button"
              className="btn"
              disabled={revoke.isPending}
              onClick={async () => {
                if (s.current) {
                  await logout();
                  qc.clear();
                  navigate("/login");
                  return;
                }
                revoke.mutate(s.id, { onError: (e) => toastError(e) });
              }}
            >
              {s.current ? "Выйти" : "Выйти здесь"}
            </button>
          </div>
        ))}
      </div>
    </RoleLayout>
  );
}
