import { useQueryClient } from "@tanstack/react-query";
import type {
  AckResponse,
  RealtimeEnvelope,
  RealtimeNamespace,
  SystemHelloPayload,
  SystemResyncRequiredPayload,
  SystemShutdownPayload,
} from "@taxi/contracts";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { io, type Socket } from "socket.io-client";
import { fetchRealtimeSnapshot } from "../api/realtime";
import { API_URL, refreshSession, signOutLocally } from "../auth/session";
import { useAuthStore } from "../stores/auth";
import { loadLastSeq, useRealtimeStore } from "../stores/realtime";
import { useToasts } from "../stores/toasts";

type EventHandler = (payload: unknown, envelope?: RealtimeEnvelope) => void;

type RealtimeContextValue = {
  namespace: RealtimeNamespace | null;
  subscribe: (type: string, handler: EventHandler) => () => void;
  sendCommand: <TResult = Record<string, unknown>>(
    type: string,
    payload?: Record<string, unknown>,
    opts?: { timeoutMs?: number; maxAttempts?: number },
  ) => Promise<TResult>;
  emitVolatile: (type: string, payload: Record<string, unknown>) => void;
  syncClock: () => Promise<{ rttMs: number; offsetMs: number } | null>;
  forceDisconnect: () => void;
  enableAirplaneMode: (seconds: number) => void;
  corruptTokenAndReconnect: () => void;
};

const RealtimeContext = createContext<RealtimeContextValue | null>(null);

function resolveNamespace(screen: string, roles: string[]): RealtimeNamespace | null {
  if (screen === "passenger" && roles.includes("passenger")) return "passenger";
  if (screen === "driver" && roles.includes("driver")) return "driver";
  if (screen === "admin" && roles.includes("admin")) return "admin";
  if (screen === "dev") {
    if (roles.includes("admin")) return "admin";
    if (roles.includes("driver")) return "driver";
    if (roles.includes("passenger")) return "passenger";
  }
  return null;
}

export function RealtimeProvider({ screen, children }: { screen: string; children: ReactNode }) {
  const status = useAuthStore((s) => s.status);
  const user = useAuthStore((s) => s.user);
  const qc = useQueryClient();

  const namespace = status === "authenticated" && user ? resolveNamespace(screen, user.roles) : null;
  const userId = user?.id ?? null;

  const socketRef = useRef<Socket | null>(null);
  const listenersRef = useRef<Map<string, Set<EventHandler>>>(new Map());
  const airplaneTimerRef = useRef<number | null>(null);
  const corruptNextTokenRef = useRef(false);

  const dispatchLocal = useCallback((type: string, payload: unknown, envelope?: RealtimeEnvelope) => {
    const set = listenersRef.current.get(type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload, envelope);
      } catch {
        // изолируем ошибки подписчиков
      }
    }
  }, []);

  const performResync = useCallback(
    async (ns: RealtimeNamespace, uid: string, reason: string) => {
      try {
        const snap = await fetchRealtimeSnapshot(ns);
        useRealtimeStore.getState().setLastAppliedSeq(ns, uid, snap.seq);
        useRealtimeStore.getState().setUnreadOverride(snap.notificationsUnread);
        useRealtimeStore.getState().appendLog({
          direction: "sys",
          type: "snapshot.applied",
          seq: snap.seq,
          status: "ok",
          summary: `resync (${reason}) → seq=${snap.seq}, unread=${snap.notificationsUnread}`,
        });
        qc.invalidateQueries({ queryKey: ["notifications", ns] });
        if (ns === "driver") qc.invalidateQueries({ queryKey: ["driver", "profile"] });
      } catch (err) {
        useRealtimeStore.getState().appendLog({
          direction: "sys",
          type: "snapshot.failed",
          seq: null,
          status: "error",
          summary: (err as Error).message,
        });
      }
    },
    [qc],
  );

  const sendCommand = useCallback(
    async <TResult = Record<string, unknown>>(
      type: string,
      payload: Record<string, unknown> = {},
      opts: { timeoutMs?: number; maxAttempts?: number } = {},
    ): Promise<TResult> => {
      const socket = socketRef.current;
      if (!socket?.connected) {
        throw new Error("WebSocket не подключён");
      }
      const commandId = crypto.randomUUID();
      const timeoutMs = opts.timeoutMs ?? 5_000;
      const maxAttempts = opts.maxAttempts ?? 3;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        useRealtimeStore
          .getState()
          .setPendingCommand({ commandId, type, sentAt: Date.now(), attempts: attempt }, commandId);
        useRealtimeStore.getState().appendLog({
          direction: "out",
          type,
          seq: null,
          status: "ok",
          summary: `cmd ${commandId.slice(0, 8)} (попытка ${attempt}/${maxAttempts})`,
        });

        try {
          const ack = (await socket.timeout(timeoutMs).emitWithAck(type, { commandId, ...payload })) as AckResponse;
          useRealtimeStore.getState().setPendingCommand(null, commandId);
          if (ack.ok) {
            return ack.result as TResult;
          }
          if (ack.error.code === "IN_PROGRESS" && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 300 + Math.random() * 400));
            continue;
          }
          throw new Error(`${ack.error.code}: ${ack.error.message}`);
        } catch (err) {
          if (attempt >= maxAttempts) {
            useRealtimeStore.getState().setPendingCommand(null, commandId);
            throw err;
          }
          const backoffMs = 400 * attempt + Math.floor(Math.random() * 400);
          await new Promise((r) => setTimeout(r, backoffMs));
        }
      }
      throw new Error("Команда не получила подтверждения");
    },
    [],
  );

  const emitVolatile = useCallback((type: string, payload: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (!socket?.connected) return;
    socket.volatile.emit(type, payload);
  }, []);

  const syncClock = useCallback(async (): Promise<{ rttMs: number; offsetMs: number } | null> => {
    const socket = socketRef.current;
    if (!socket?.connected) return null;

    let best: { rttMs: number; offsetMs: number } | null = null;
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      try {
        const res = await sendCommand<{ serverMs?: number; serverTime: string }>(
          "system.time.sync",
          { clientSentAt: t0 },
          { timeoutMs: 3_000, maxAttempts: 1 },
        );
        const t1 = Date.now();
        const rttMs = Math.max(0, t1 - t0);
        const serverMs = typeof res.serverMs === "number" ? res.serverMs : new Date(res.serverTime).getTime();
        const offsetMs = Math.round(serverMs - (t0 + t1) / 2);
        if (!best || rttMs < best.rttMs) {
          best = { rttMs, offsetMs };
        }
      } catch {
        // пропускаем единичный сбой замера
      }
    }
    if (best) {
      useRealtimeStore.getState().setClockSync(best.rttMs, best.offsetMs);
    }
    return best;
  }, [sendCommand]);

  useEffect(() => {
    if (!namespace || !userId) {
      socketRef.current?.disconnect();
      socketRef.current = null;
      useRealtimeStore.getState().reset();
      return;
    }

    useRealtimeStore.getState().setConnection("connecting");

    const base = API_URL || window.location.origin;
    const socket = io(`${base}/${namespace}`, {
      transports: ["websocket"],
      reconnection: true,
      reconnectionDelay: 1_000,
      reconnectionDelayMax: 5_000,
      randomizationFactor: 0.5,
      auth: (cb) => {
        const token = corruptNextTokenRef.current
          ? "invalid.broken.token"
          : (useAuthStore.getState().accessToken ?? "");
        corruptNextTokenRef.current = false;
        const lastSeq = loadLastSeq(namespace, userId);
        cb({
          token,
          ...(lastSeq !== null ? { lastSeq } : {}),
          tabId: useRealtimeStore.getState().tabId,
          appVersion: "0.1.0",
        });
      },
    });
    socketRef.current = socket;

    socket.on("system.hello", (hello: SystemHelloPayload) => {
      useRealtimeStore.getState().setHello({
        namespace,
        userId,
        instanceId: hello.instanceId,
        streamSeq: hello.streamSeq,
        resumed: hello.resumed,
      });
      dispatchLocal("system.hello", hello);
      void syncClock();
    });

    socket.on("system.resync.required", (payload: SystemResyncRequiredPayload) => {
      useRealtimeStore.getState().appendLog({
        direction: "in",
        type: "system.resync.required",
        seq: null,
        status: "gap",
        summary: `reason=${payload.reason}`,
      });
      void performResync(namespace, userId, payload.reason);
    });

    socket.on("system.shutdown", (payload: SystemShutdownPayload) => {
      useRealtimeStore.getState().appendLog({
        direction: "sys",
        type: "system.shutdown",
        seq: null,
        status: "ok",
        summary: `инстанс останавливается, переподключение через ${payload.reconnectInMs} мс`,
      });
      socket.disconnect();
      window.setTimeout(() => {
        if (socketRef.current === socket) socket.connect();
      }, payload.reconnectInMs);
    });

    socket.on("session.revoked", (payload: { reason?: string }) => {
      useRealtimeStore.getState().setConnection("unauthorized");
      useToasts.getState().push({
        kind: "error",
        title: "Сессия завершена",
        detail: payload.reason ?? "Выход выполнен на другом устройстве",
      });
      signOutLocally(payload.reason ?? "SESSION_REVOKED");
    });

    socket.on("auth.refresh.required", () => {
      void refreshSession().then((ok) => {
        const freshToken = useAuthStore.getState().accessToken;
        if (ok && freshToken && socket.connected) {
          void sendCommand("auth.refresh", { token: freshToken }, { maxAttempts: 2 }).catch(() => undefined);
        }
      });
    });

    socket.on("notifications.read_sync", (payload: { unreadCount: number }) => {
      useRealtimeStore.getState().setUnreadOverride(payload.unreadCount);
      qc.invalidateQueries({ queryKey: ["notifications", namespace] });
    });

    socket.on("presence.changed", (payload: unknown) => {
      dispatchLocal("presence.changed", payload);
      if (namespace === "admin") {
        qc.invalidateQueries({ queryKey: ["admin", "realtime", "stats"] });
      }
    });

    // Универсальный перехватчик всех нумерованных важных событий (RealtimeEnvelope)
    socket.onAny((eventName: string, payload: unknown) => {
      if (
        payload &&
        typeof payload === "object" &&
        "v" in payload &&
        (payload as { v?: unknown }).v === 1 &&
        "seq" in payload &&
        typeof (payload as { seq?: unknown }).seq === "number"
      ) {
        const env = payload as RealtimeEnvelope;
        const outcome = useRealtimeStore.getState().recordInboundEnvelope(namespace, userId, env);
        if (outcome === "duplicate") return;
        if (outcome === "gap") {
          void performResync(namespace, userId, "client_gap");
        }

        if (eventName === "notification.created") {
          useRealtimeStore.getState().setUnreadOverride(null);
          qc.invalidateQueries({ queryKey: ["notifications", namespace] });
          const title = String(env.data.title ?? "Новое уведомление");
          const body = String(env.data.body ?? "");
          useToasts.getState().push({ kind: "info", title, detail: body });
          if (String(env.data.kind ?? "").startsWith("driver_profile_")) {
            qc.invalidateQueries({ queryKey: ["driver", "profile"] });
          }
        } else if (eventName === "system.notice") {
          const text = String(env.data.text ?? "");
          const level = env.data.level === "warning" ? "error" : "info";
          useToasts.getState().push({ kind: level, title: "Сообщение системы", detail: text });
        }

        dispatchLocal(eventName, env.data, env);
        return;
      }

      // Эфемерные события (координаты, статус заказа и т. д. в будущих фазах)
      if (
        eventName !== "system.hello" &&
        eventName !== "system.resync.required" &&
        eventName !== "system.shutdown" &&
        eventName !== "session.revoked" &&
        eventName !== "auth.refresh.required" &&
        eventName !== "presence.changed" &&
        eventName !== "notifications.read_sync"
      ) {
        dispatchLocal(eventName, payload);
      }
    });

    socket.on("disconnect", (reason) => {
      useRealtimeStore.getState().setConnection("disconnected");
      useRealtimeStore.getState().appendLog({
        direction: "sys",
        type: "disconnect",
        seq: null,
        status: "ok",
        summary: reason,
      });
    });

    socket.io.on("reconnect_attempt", (attempt) => {
      useRealtimeStore.getState().setConnection("reconnecting", { reconnectAttempt: attempt });
    });

    socket.on("connect_error", (err: Error & { data?: { code?: string } }) => {
      const code = err.data?.code ?? err.message;
      useRealtimeStore.getState().appendLog({
        direction: "sys",
        type: "connect_error",
        seq: null,
        status: "error",
        summary: code,
      });
      if (code === "TOKEN_EXPIRED" || code === "TOKEN_INVALID" || code === "TOKEN_MISSING") {
        void refreshSession().then((ok) => {
          if (ok && socketRef.current === socket && !socket.connected) {
            socket.connect();
          } else if (!ok) {
            useRealtimeStore.getState().setConnection("unauthorized");
          }
        });
      } else {
        useRealtimeStore.getState().setConnection("reconnecting");
      }
    });

    return () => {
      if (airplaneTimerRef.current) window.clearTimeout(airplaneTimerRef.current);
      socket.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
    };
  }, [namespace, userId, dispatchLocal, performResync, qc, sendCommand, syncClock]);

  const subscribe = useCallback((type: string, handler: EventHandler) => {
    let set = listenersRef.current.get(type);
    if (!set) {
      set = new Set();
      listenersRef.current.set(type, set);
    }
    set.add(handler);
    return () => {
      listenersRef.current.get(type)?.delete(handler);
    };
  }, []);

  const forceDisconnect = useCallback(() => {
    const s = socketRef.current;
    if (!s) return;
    s.disconnect();
    window.setTimeout(() => {
      if (socketRef.current === s) s.connect();
    }, 300);
  }, []);

  const enableAirplaneMode = useCallback((seconds: number) => {
    const s = socketRef.current;
    if (!s) return;
    const until = Date.now() + seconds * 1_000;
    useRealtimeStore.getState().setAirplaneUntil(until);
    useRealtimeStore.getState().appendLog({
      direction: "sys",
      type: "airplane_mode",
      seq: null,
      status: "ok",
      summary: `офлайн на ${seconds} с (до ${new Date(until).toLocaleTimeString("ru-RU")})`,
    });
    s.disconnect();
    if (airplaneTimerRef.current) window.clearTimeout(airplaneTimerRef.current);
    airplaneTimerRef.current = window.setTimeout(() => {
      useRealtimeStore.getState().setAirplaneUntil(null);
      if (socketRef.current === s) s.connect();
    }, seconds * 1_000);
  }, []);

  const corruptTokenAndReconnect = useCallback(() => {
    const s = socketRef.current;
    if (!s) return;
    corruptNextTokenRef.current = true;
    s.disconnect();
    window.setTimeout(() => {
      if (socketRef.current === s) s.connect();
    }, 150);
  }, []);

  const value = useMemo<RealtimeContextValue>(
    () => ({
      namespace,
      subscribe,
      sendCommand,
      emitVolatile,
      syncClock,
      forceDisconnect,
      enableAirplaneMode,
      corruptTokenAndReconnect,
    }),
    [
      namespace,
      subscribe,
      sendCommand,
      emitVolatile,
      syncClock,
      forceDisconnect,
      enableAirplaneMode,
      corruptTokenAndReconnect,
    ],
  );

  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime(): RealtimeContextValue | null {
  return useContext(RealtimeContext);
}

export function useRealtimeEvent(type: string, handler: EventHandler): void {
  const ctx = useContext(RealtimeContext);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!ctx) return;
    return ctx.subscribe(type, (payload, env) => handlerRef.current(payload, env));
  }, [ctx, type]);
}
