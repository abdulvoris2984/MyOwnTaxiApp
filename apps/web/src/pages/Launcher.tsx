import { useEffect, useState } from "react";
import { API_URL } from "../api/client";
import { useFlags, useInstances, useLive, useMeta, useReady, useUpdateFlag } from "../api/hooks";
import { ROLES, type Role } from "../components/RoleLayout";
import { ThemeToggle } from "../components/ThemeToggle";
import { roleHostUrl } from "../lib/hosts";
import { useAppStore } from "../stores/app";

type Status = "ok" | "warn" | "bad" | "unknown";

function StatusCard({ title, status, lines }: { title: string; status: Status; lines: string[] }) {
  return (
    <div className="card">
      <div className="card__head">
        <span className={`dot ${status === "unknown" ? "" : `dot--${status}`}`} aria-hidden />
        {title}
      </div>
      {lines.map((l) => (
        <div key={l} className="card__meta">
          {l}
        </div>
      ))}
    </div>
  );
}

/**
 * Окна ролей нужного размера: пассажир и водитель — «телефон», симулятор — широкий экран.
 * Роли с входом открываются на своих хостах *.localhost: cookie привязаны к хосту, поэтому
 * в одном браузере одновременно живут сессии пассажира, двух водителей и админа (ADR 0021).
 */
const WINDOWS: {
  key: string;
  role: Role;
  label: string;
  host: string | null;
  path: string;
  width: number;
  height: number;
}[] = [
  {
    key: "passenger",
    role: "passenger",
    label: "Пассажир",
    host: "passenger",
    path: "/passenger",
    width: 390,
    height: 844,
  },
  { key: "driver", role: "driver", label: "Водитель", host: "driver", path: "/driver", width: 390, height: 844 },
  { key: "driver2", role: "driver", label: "Водитель 2", host: "driver2", path: "/driver", width: 390, height: 844 },
  { key: "admin", role: "admin", label: "Админ", host: "admin", path: "/admin", width: 1100, height: 800 },
  { key: "sim", role: "sim", label: "Симулятор", host: null, path: "/sim", width: 1280, height: 800 },
  { key: "dev", role: "dev", label: "Dev-панель", host: null, path: "/dev", width: 1100, height: 800 },
];

function openRoleWindow(w: (typeof WINDOWS)[number]) {
  window.open(roleHostUrl(w.host, w.path), `yc-${w.key}`, `popup,width=${w.width},height=${w.height}`);
}

function useTick(ms: number) {
  const [, setN] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setN((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

export function Launcher() {
  const live = useLive();
  const ready = useReady();
  const meta = useMeta();
  const flags = useFlags();
  const instances = useInstances();
  const updateFlag = useUpdateFlag();
  const offset = useAppStore((s) => s.serverOffsetMs);
  useTick(1_000);

  const apiStatus: Status = live.isError
    ? "bad"
    : live.data
      ? ready.data?.status === "ready"
        ? "ok"
        : "warn"
      : "unknown";
  const pg = ready.data?.checks.postgres;
  const redis = ready.data?.checks.redis;
  const serverNow = offset === null ? null : new Date(Date.now() + offset);

  return (
    <>
      <header className="topbar" style={{ background: "var(--color-text)", color: "var(--color-bg)" }}>
        <h1 className="topbar__title">
          <span
            style={{
              background: "var(--color-accent)",
              color: "var(--color-accent-text)",
              padding: "2px 8px",
              borderRadius: 6,
            }}
          >
            YC
          </span>{" "}
          YandexClone · Dev Launcher
        </h1>
        <ThemeToggle />
      </header>

      <main className="page">
        <h2 className="section-title">Состояние системы</h2>
        <div className="grid">
          <StatusCard
            title="API"
            status={apiStatus}
            lines={
              live.data
                ? [
                    `работает ${live.data.uptimeS} с`,
                    `задержка event loop ${live.data.eventLoopLagMs} мс`,
                    API_URL || "/api через прокси Vite",
                  ]
                : [
                    live.isError ? "не отвечает — запущен ли npm run dev?" : "проверяю…",
                    API_URL || "/api через прокси Vite",
                  ]
            }
          />
          <StatusCard
            title="PostgreSQL + PostGIS"
            status={!pg ? "unknown" : pg.ok ? "ok" : "bad"}
            lines={pg ? (pg.ok ? [`${pg.latencyMs} мс`, `PostGIS ${pg.postgis}`] : [pg.error ?? "недоступен"]) : ["—"]}
          />
          <StatusCard
            title="Redis"
            status={!redis ? "unknown" : redis.ok ? "ok" : "bad"}
            lines={redis ? (redis.ok ? [`${redis.latencyMs} мс`] : [redis.error ?? "недоступен"]) : ["—"]}
          />
          <StatusCard
            title="Часы"
            status={offset === null ? "unknown" : Math.abs(offset) < 1_000 ? "ok" : "warn"}
            lines={[
              serverNow ? `сервер: ${serverNow.toLocaleTimeString("ru-RU")}` : "сервер: —",
              offset === null ? "смещение: —" : `смещение браузера: ${offset} мс`,
              meta.data ? `${meta.data.instanceId} · v${meta.data.build.version}` : "",
            ].filter(Boolean)}
          />
        </div>

        <h2 className="section-title">Открыть окна ролей</h2>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {WINDOWS.map((w) => (
            <button
              key={w.key}
              type="button"
              className="btn"
              onClick={() => openRoleWindow(w)}
              title={roleHostUrl(w.host, w.path)}
            >
              <span className="role-chip" style={{ background: ROLES[w.role].color }} aria-hidden />
              {w.label}
              {w.host && <span className="muted"> · {w.host}.localhost</span>}
            </button>
          ))}
          <a className="btn btn--accent" href={`${API_URL}/docs`} target="_blank" rel="noreferrer">
            Swagger /docs
          </a>
        </div>

        <h2 className="section-title">Фича-флаги</h2>
        <div className="card list">
          {flags.isError && <span className="muted">Не удалось загрузить флаги</span>}
          {flags.data?.items.length === 0 && <span className="muted">Флагов нет — выполни npm run db:seed</span>}
          {flags.data?.items.map((f) => (
            <div key={f.key} className="row">
              <div>
                <code>{f.key}</code>
                <div className="muted">{f.description}</div>
              </div>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={f.enabled}
                aria-label={`Флаг ${f.key}`}
                disabled={updateFlag.isPending}
                onClick={() => updateFlag.mutate({ key: f.key, enabled: !f.enabled })}
              />
            </div>
          ))}
        </div>

        <h2 className="section-title">Живые экземпляры API (heartbeat в Redis)</h2>
        <div className="card list">
          {instances.data?.items.length === 0 && <span className="muted">Нет живых инстансов</span>}
          {instances.data?.items.map((i) => (
            <div key={i.instanceId} className="row">
              <code>{i.instanceId}</code>
              <span className="muted">
                pid {i.pid} · v{i.version} · ключ живёт ещё {i.ttlS} с
              </span>
            </div>
          ))}
        </div>
      </main>
    </>
  );
}
