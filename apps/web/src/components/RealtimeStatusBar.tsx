import { useEffect, useState } from "react";
import { useAuthStore } from "../stores/auth";
import { useRealtimeStore } from "../stores/realtime";

const LABELS = {
  idle: "ожидание",
  connecting: "подключение…",
  connected: "онлайн",
  reconnecting: "переподключение…",
  disconnected: "нет связи",
  unauthorized: "нет сессии",
} as const;

export function RealtimeStatusPill() {
  const authStatus = useAuthStore((s) => s.status);
  const connection = useRealtimeStore((s) => s.connection);
  const instanceId = useRealtimeStore((s) => s.instanceId);
  const rttMs = useRealtimeStore((s) => s.rttMs);
  const serverOffsetMs = useRealtimeStore((s) => s.serverOffsetMs);
  const airplaneUntil = useRealtimeStore((s) => s.airplaneUntil);

  if (authStatus !== "authenticated" || connection === "idle") return null;

  const tone =
    connection === "connected"
      ? "rt-pill--ok"
      : connection === "connecting" || connection === "reconnecting"
        ? "rt-pill--warn"
        : "rt-pill--err";

  const title = [
    `Инстанс: ${instanceId ?? "—"}`,
    `RTT: ${rttMs !== null ? `${rttMs} мс` : "—"}`,
    `Δчасов: ${serverOffsetMs !== null ? `${serverOffsetMs > 0 ? "+" : ""}${serverOffsetMs} мс` : "—"}`,
  ].join(" · ");

  return (
    <span className={`rt-pill ${tone}`} title={title}>
      <span className="rt-pill__dot" aria-hidden />
      <span>{airplaneUntil ? "самолёт" : LABELS[connection]}</span>
      {instanceId && connection === "connected" && <span className="mono">{instanceId}</span>}
    </span>
  );
}

/** Баннер «Нет связи с сервером», появляется если WS отсутствует дольше 5 секунд. */
export function RealtimeOfflineBanner() {
  const connection = useRealtimeStore((s) => s.connection);
  const disconnectedSince = useRealtimeStore((s) => s.disconnectedSince);
  const reconnectAttempt = useRealtimeStore((s) => s.reconnectAttempt);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!disconnectedSince || connection === "connected" || connection === "idle") {
      setVisible(false);
      return;
    }
    const elapsed = Date.now() - disconnectedSince;
    if (elapsed >= 5_000) {
      setVisible(true);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), 5_000 - elapsed);
    return () => window.clearTimeout(timer);
  }, [connection, disconnectedSince]);

  if (!visible) return null;

  return (
    <div className="rt-offline-banner" role="status">
      Нет связи с сервером WebSocket · попытка переподключения #{Math.max(1, reconnectAttempt)}…
    </div>
  );
}
