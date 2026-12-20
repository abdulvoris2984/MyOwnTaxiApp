import { RefreshResponse } from "@taxi/contracts";
import { type SessionData, useAuthStore } from "../stores/auth";

/** API на том же origin через прокси Vite (ADR 0021). VITE_API_URL — только если API на другом адресе. */
export const API_URL: string = import.meta.env.VITE_API_URL ?? "";

const LOCK_NAME = "auth-refresh";
const LOCKS_TOGGLE_KEY = "dev:auth:disableWebLocks";

type AuthMessage = { type: "session"; data: SessionData } | { type: "logout"; reason: string | null };

/**
 * BroadcastChannel('auth') — сообщения между вкладками ОДНОГО origin:
 * одна вкладка обновила токен или вышла — остальные узнают сразу.
 * Вкладки других ролей (другой поддомен = другой origin) этот канал не слышат — у них своя сессия.
 */
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("auth");

channel?.addEventListener("message", (event: MessageEvent<AuthMessage>) => {
  const msg = event.data;
  if (msg.type === "session") useAuthStore.getState().setSession(msg.data);
  if (msg.type === "logout") useAuthStore.getState().setAnonymous(msg.reason);
});

const broadcast = (msg: AuthMessage) => channel?.postMessage(msg);

/** Dev-переключатель: без Web Locks видно, как сервер спасает гонку вкладок окном терпимости (10 с). */
export function webLocksDisabled(): boolean {
  try {
    return window.localStorage.getItem(LOCKS_TOGGLE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setWebLocksDisabled(disabled: boolean): void {
  try {
    if (disabled) window.localStorage.setItem(LOCKS_TOGGLE_KEY, "1");
    else window.localStorage.removeItem(LOCKS_TOGGLE_KEY);
  } catch {
    // приватный режим
  }
}

/** Вошли (по коду или dev-кнопкой): сохранить в памяти и сообщить соседним вкладкам. */
export function applySession(data: SessionData): void {
  useAuthStore.getState().setSession(data);
  broadcast({ type: "session", data });
}

export function signOutLocally(reason: string | null): void {
  useAuthStore.getState().setAnonymous(reason);
  broadcast({ type: "logout", reason });
}

let inflight: Promise<boolean> | null = null;

/**
 * Обновить access-токен по refresh-cookie. Три слоя защиты от ложной «кражи» при гонке вкладок:
 * 1) single-flight внутри вкладки — 5 одновременных 401 дают ОДИН запрос;
 * 2) Web Lock 'auth-refresh' между вкладками origin — обновляет одна, остальные получают токен через BroadcastChannel;
 * 3) окно терпимости 10 с на сервере.
 * true — токен есть; false — сессии нет (экран входа) или нет связи.
 */
export function refreshSession(): Promise<boolean> {
  if (inflight) return inflight;
  const startedAtVersion = useAuthStore.getState().version;

  const run = async (): Promise<boolean> => {
    const before = useAuthStore.getState();
    // Пока ждали блокировку, соседняя вкладка уже обновила токен и прислала его — второй запрос не нужен
    if (before.version !== startedAtVersion && before.accessToken) return true;

    before.setRefreshing(true);
    before.noteRefreshCall();
    try {
      const res = await fetch(`${API_URL}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": crypto.randomUUID() },
        body: "{}",
        credentials: "same-origin",
      });
      const json: unknown = await res.json().catch(() => null);
      if (res.ok) {
        applySession(RefreshResponse.parse(json));
        return true;
      }
      const code = (json as { error?: { code?: string } } | null)?.error?.code ?? `HTTP_${res.status}`;
      if (res.status === 401) {
        // Кража или отзыв сессии касаются всех вкладок этого origin; «нет cookie» при первом заходе — только этой
        if (code === "REFRESH_REUSED" || code === "SESSION_REVOKED") signOutLocally(code);
        else useAuthStore.getState().setAnonymous(useAuthStore.getState().status === "unknown" ? null : code);
      }
      return false;
    } catch {
      // Нет связи: не выкидываем пользователя, попробуем при следующем запросе
      return false;
    } finally {
      useAuthStore.getState().setRefreshing(false);
    }
  };

  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  const task = locks && !webLocksDisabled() ? locks.request(LOCK_NAME, run) : run();
  inflight = task.finally(() => {
    inflight = null;
  });
  return inflight;
}

/** При загрузке приложения: есть ли живая сессия (cookie уйдёт сам). */
export async function bootstrapSession(): Promise<void> {
  if (useAuthStore.getState().status !== "unknown") return;
  const ok = await refreshSession();
  if (!ok && useAuthStore.getState().status === "unknown") useAuthStore.getState().setAnonymous(null);
}

export async function logout(): Promise<void> {
  try {
    await fetch(`${API_URL}/api/v1/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      credentials: "same-origin",
    });
  } finally {
    signOutLocally(null);
  }
}
