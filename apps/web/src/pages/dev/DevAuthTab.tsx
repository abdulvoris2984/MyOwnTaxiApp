import { useQueryClient } from "@tanstack/react-query";
import { MeResponse } from "@taxi/contracts";
import { useEffect, useMemo, useState } from "react";
import { apiRequest } from "../../api/client";
import { useDevUsers } from "../../api/hooks";
import { devLoginAs, useRunJob, useSmsInbox } from "../../api/identity";
import { logout, refreshSession, setWebLocksDisabled, webLocksDisabled } from "../../auth/session";
import { roleHostUrl } from "../../lib/hosts";
import { useAuthStore } from "../../stores/auth";
import { toastError, useToasts } from "../../stores/toasts";

function decodePart(part: string | undefined): Record<string, unknown> | null {
  if (!part) return null;
  try {
    const binary = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function useNow(ms = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Инспектор access-токена: JWT подписан, но НЕ зашифрован — header и payload читаются без ключа. */
function TokenInspector() {
  const token = useAuthStore((s) => s.accessToken);
  const refreshCount = useAuthStore((s) => s.refreshCount);
  const status = useAuthStore((s) => s.status);
  const corrupt = useAuthStore((s) => s.corruptToken);
  const qc = useQueryClient();
  const now = useNow();
  const [log, setLog] = useState<string[]>([]);
  const [header, payload] = useMemo(() => {
    const [h, p] = (token ?? "").split(".");
    return [decodePart(h), decodePart(p)];
  }, [token]);
  const exp = typeof payload?.exp === "number" ? payload.exp * 1000 : null;
  const left = exp ? Math.round((exp - now) / 1000) : null;
  const addLog = (line: string) =>
    setLog((l) => [`${new Date().toLocaleTimeString("ru-RU")} ${line}`, ...l].slice(0, 8));

  return (
    <div className="card list">
      <div className="card__head">
        Инспектор access-токена <span className="badge">{status}</span>
        <span className="muted"> · запросов /auth/refresh из этой вкладки: {refreshCount}</span>
      </div>
      {!token ? (
        <div className="muted">Вкладка не вошла. Войдите кнопкой ниже — токен появится здесь.</div>
      ) : (
        <>
          <div className="token-grid">
            <div>
              <div className="muted">header</div>
              <pre className="token-json">{JSON.stringify(header, null, 2)}</pre>
            </div>
            <div>
              <div className="muted">payload</div>
              <pre className="token-json">{JSON.stringify(payload, null, 2)}</pre>
            </div>
          </div>
          <div>
            {left === null
              ? "—"
              : left > 0
                ? `истекает через ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`
                : `истёк ${-left} с назад (сервер допускает ±30 с)`}
          </div>
        </>
      )}
      <div className="quick-login">
        <button
          type="button"
          className="btn"
          disabled={!token}
          onClick={() => {
            corrupt();
            addLog("подпись испорчена — следующий запрос получит 401 TOKEN_INVALID");
          }}
        >
          Испортить токен
        </button>
        <button
          type="button"
          className="btn"
          disabled={!token}
          onClick={async () => {
            try {
              const before = useAuthStore.getState().refreshCount;
              const me = await apiRequest("/api/v1/me", { schema: MeResponse });
              const after = useAuthStore.getState().refreshCount;
              addLog(
                `GET /me → 200 (${me.displayName ?? me.phoneMasked})${after > before ? " после refresh и повтора" : ""}`,
              );
            } catch (err) {
              addLog(`GET /me → ошибка ${(err as Error).message}`);
            }
          }}
        >
          Запрос GET /me
        </button>
        <button
          type="button"
          className="btn"
          onClick={async () => addLog(`refresh → ${(await refreshSession()) ? "ok" : "нет сессии"}`)}
        >
          Обновить токен сейчас
        </button>
        <button
          type="button"
          className="btn"
          disabled={!token}
          onClick={async () => {
            await logout();
            qc.clear();
            addLog("выход: сессия отозвана, sid в denylist");
          }}
        >
          Выйти
        </button>
      </div>
      {log.length > 0 && (
        <pre className="token-json" aria-live="polite">
          {log.join("\n")}
        </pre>
      )}
    </div>
  );
}

function WebLocksToggle() {
  const [disabled, setDisabled] = useState(webLocksDisabled);
  const supported = typeof navigator !== "undefined" && Boolean(navigator.locks);
  return (
    <div className="card row">
      <div>
        <strong>Web Locks для refresh</strong>
        <div className="muted">
          {supported ? "Браузер поддерживает navigator.locks." : "navigator.locks недоступен."} Выключите и откройте 2
          вкладки одного хоста: гонку refresh спасёт окно терпимости на сервере (10 с).
        </div>
      </div>
      <button
        type="button"
        className="switch"
        role="switch"
        aria-checked={!disabled}
        aria-label="Использовать Web Locks"
        onClick={() => {
          setWebLocksDisabled(!disabled);
          setDisabled(!disabled);
        }}
      />
    </div>
  );
}

function SmsInboxCard() {
  const inbox = useSmsInbox();
  return (
    <div className="card list">
      <div className="card__head">Входящие SMS (dev:sms:inbox, обновление каждые 2 с)</div>
      {inbox.data?.items.length === 0 && <span className="muted">Пусто — запросите код на экране входа</span>}
      {inbox.data?.items.slice(0, 10).map((m) => (
        <div key={m.id} className="row">
          <span>
            <code>{m.toMasked}</code> {m.text}
          </span>
          <span className="muted">{new Date(m.createdAt).toLocaleTimeString("ru-RU")}</span>
        </div>
      ))}
    </div>
  );
}

function QuickLoginCard() {
  const users = useDevUsers();
  const qc = useQueryClient();
  return (
    <div className="card list">
      <div className="card__head">Быстрый вход в этой вкладке (localhost)</div>
      <div className="quick-login">
        {users.data?.items.map((u) => (
          <button
            key={u.id}
            type="button"
            className="btn"
            onClick={() =>
              devLoginAs(u.id)
                .then(() => qc.invalidateQueries())
                .catch(toastError)
            }
          >
            {u.displayName ?? u.phoneMasked} <span className="muted">· {u.roles.join(", ")}</span>
          </button>
        ))}
      </div>
      <div className="muted">Окна ролей на своих хостах (у каждого — своя cookie и своя сессия):</div>
      <div className="quick-login">
        {[
          ["passenger", "/passenger"],
          ["driver", "/driver"],
          ["driver2", "/driver"],
          ["admin", "/admin"],
        ].map(([sub, path]) => (
          <a key={sub} className="btn" href={roleHostUrl(sub ?? null, path ?? "/")} target="_blank" rel="noreferrer">
            {sub}.localhost ↗
          </a>
        ))}
      </div>
    </div>
  );
}

function JobsCard() {
  const run = useRunJob();
  return (
    <div className="card list">
      <div className="card__head">Фоновые задачи (раз в час, под арендой lock:job:* в Redis)</div>
      <div className="quick-login">
        {(["driver-documents-expiry", "auth-tokens-cleanup"] as const).map((name) => (
          <button
            key={name}
            type="button"
            className="btn"
            disabled={run.isPending}
            onClick={() =>
              run.mutate(name, {
                onSuccess: (r) =>
                  useToasts.getState().push({
                    kind: "info",
                    title: `${r.job}: ${r.acquired ? `обработано ${r.affected}` : "аренда занята другим экземпляром"}`,
                    detail: `${r.tookMs} мс`,
                  }),
                onError: toastError,
              })
            }
          >
            Запустить {name}
          </button>
        ))}
      </div>
    </div>
  );
}

export function DevAuthTab() {
  return (
    <div className="list" style={{ marginTop: "var(--space-4)" }}>
      <TokenInspector />
      <div className="grid">
        <SmsInboxCard />
        <QuickLoginCard />
      </div>
      <WebLocksToggle />
      <JobsCard />
    </div>
  );
}
