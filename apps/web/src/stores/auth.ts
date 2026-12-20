import type { PublicUser, UserRole } from "@taxi/contracts";
import { create } from "zustand";

export type AuthStatus = "unknown" | "anonymous" | "authenticated" | "refreshing";

export type SessionData = {
  accessToken: string;
  accessTokenExpiresAt: string;
  user: PublicUser;
  session: { id: string };
};

type AuthState = {
  /** unknown — ещё не спросили сервер (показываем заставку, чтобы не мигал экран входа) */
  status: AuthStatus;
  accessToken: string | null;
  accessTokenExpiresAt: string | null;
  user: PublicUser | null;
  sessionId: string | null;
  /** Растёт при каждом новом токене: так вкладка, ждавшая Web Lock, понимает, что токен уже обновили за неё */
  version: number;
  /** Код последней ошибки сессии (SESSION_REVOKED, REFRESH_REUSED…) — для понятного сообщения на экране входа */
  lastError: string | null;
  /** Сколько раз ЭТА вкладка ходила в /auth/refresh — видно в инспекторе токена */
  refreshCount: number;
  setSession: (data: SessionData) => void;
  setAnonymous: (reason?: string | null) => void;
  setRefreshing: (on: boolean) => void;
  /** Обновить профиль в памяти (имя после PATCH /me) — без лишнего refresh и ротации токена */
  patchUser: (user: PublicUser) => void;
  noteRefreshCall: () => void;
  /** Dev: испортить подпись access-токена, чтобы проверить обработку 401 TOKEN_INVALID */
  corruptToken: () => void;
};

/**
 * Состояние входа. НЕ сохраняется на диск: access-токен живёт только в памяти вкладки
 * (XSS не найдёт его в localStorage), а после перезагрузки страница заново спрашивает /auth/refresh —
 * refresh-токен лежит в httpOnly-cookie, недоступной JavaScript.
 */
export const useAuthStore = create<AuthState>((set, get) => ({
  status: "unknown",
  accessToken: null,
  accessTokenExpiresAt: null,
  user: null,
  sessionId: null,
  version: 0,
  lastError: null,
  refreshCount: 0,
  setSession: (data) =>
    set((s) => ({
      status: "authenticated",
      accessToken: data.accessToken,
      accessTokenExpiresAt: data.accessTokenExpiresAt,
      user: data.user,
      sessionId: data.session.id,
      version: s.version + 1,
      lastError: null,
    })),
  setAnonymous: (reason = null) =>
    set((s) => ({
      status: "anonymous",
      accessToken: null,
      accessTokenExpiresAt: null,
      user: null,
      sessionId: null,
      version: s.version + 1,
      lastError: reason,
    })),
  patchUser: (user) =>
    set((s) => (s.user && s.user.id === user.id ? { user: { ...s.user, displayName: user.displayName } } : {})),
  setRefreshing: (on) => {
    const { status, user } = get();
    if (on && status === "authenticated") set({ status: "refreshing" });
    if (!on && status === "refreshing") set({ status: user ? "authenticated" : "anonymous" });
  },
  noteRefreshCall: () => set((s) => ({ refreshCount: s.refreshCount + 1 })),
  corruptToken: () => {
    const token = get().accessToken;
    if (!token) return;
    const [h, p, sig = ""] = token.split(".");
    const i = Math.floor(sig.length / 2);
    const broken = sig.slice(0, i) + (sig[i] === "A" ? "B" : "A") + sig.slice(i + 1);
    set({ accessToken: `${h}.${p}.${broken}` });
  },
}));

export const hasRole = (user: PublicUser | null, role: UserRole) => Boolean(user?.roles.includes(role));

/** Ключ кэша TanStack Query для данных текущего пользователя: сменился пользователь — другой кэш. */
export const useUserKey = () => useAuthStore((s) => s.user?.id ?? "anon");
