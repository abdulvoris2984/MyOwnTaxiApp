import type { RealtimeNamespace } from "@taxi/contracts";
import { useState } from "react";
import { useDevUsers } from "../../api/hooks";
import { useDevAckDelay, useDevRealtimeEmit, useDevTrimStream } from "../../api/realtime";
import { useRealtime } from "../../realtime/RealtimeProvider";
import { useAuthStore } from "../../stores/auth";
import { useRealtimeStore } from "../../stores/realtime";
import { useToasts } from "../../stores/toasts";

export function DevRealtimeTab() {
  const rt = useRealtime();
  const user = useAuthStore((s) => s.user);
  const connection = useRealtimeStore((s) => s.connection);
  const instanceId = useRealtimeStore((s) => s.instanceId);
  const rttMs = useRealtimeStore((s) => s.rttMs);
  const serverOffsetMs = useRealtimeStore((s) => s.serverOffsetMs);
  const lastAppliedSeq = useRealtimeStore((s) => s.lastAppliedSeq);
  const tabId = useRealtimeStore((s) => s.tabId);
  const eventLog = useRealtimeStore((s) => s.eventLog);
  const clearLog = useRealtimeStore((s) => s.clearLog);

  const users = useDevUsers();
  const emit = useDevRealtimeEmit();
  const trim = useDevTrimStream();
  const ackDelay = useDevAckDelay();
  const pushToast = useToasts((s) => s.push);

  const [targetNs, setTargetNs] = useState<RealtimeNamespace>("passenger");
  const [targetUserId, setTargetUserId] = useState("");
  const [emitText, setEmitText] = useState("Проверка доставки и дедупликации");
  const [duplicate, setDuplicate] = useState(false);
  const [delayMs, setDelayMs] = useState(0);
  const [echoPending, setEchoPending] = useState(false);

  const resolvedTargetUser = targetUserId || user?.id || users.data?.items[0]?.id || "";

  async function handleEcho() {
    if (!rt) return;
    setEchoPending(true);
    try {
      const res = await rt.sendCommand<{ text: string; instanceId: string }>("dev.echo", {
        text: `echo @ ${new Date().toLocaleTimeString("ru-RU")}`,
      });
      pushToast({ kind: "info", title: `Ack от ${res.instanceId}`, detail: res.text });
    } catch (err) {
      pushToast({ kind: "error", title: "Команда dev.echo не прошла", detail: (err as Error).message });
    } finally {
      setEchoPending(false);
    }
  }

  async function handleClockSync() {
    if (!rt) return;
    const res = await rt.syncClock();
    if (res) {
      pushToast({
        kind: "info",
        title: `Часы синхронизированы по WS (5 замеров)`,
        detail: `Мин. RTT: ${res.rttMs} мс · смещение: ${res.offsetMs > 0 ? "+" : ""}${res.offsetMs} мс`,
      });
    }
  }

  return (
    <div className="list" style={{ marginTop: "var(--space-3)" }}>
      <div className="card list">
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <strong>Состояние WebSocket-соединения вкладки</strong>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <span className={`pill-badge ${connection === "connected" ? "pill-badge--ok" : ""} mono`}>
              {connection} · ns=/{rt?.namespace ?? "—"}
            </span>
            <span className="pill-badge mono">инстанс: {instanceId ?? "—"}</span>
            <span className="pill-badge mono">lastSeq: {lastAppliedSeq ?? "—"}</span>
            <span className="pill-badge mono">
              RTT: {rttMs !== null ? `${rttMs} мс` : "—"} · Δчасов:{" "}
              {serverOffsetMs !== null ? `${serverOffsetMs > 0 ? "+" : ""}${serverOffsetMs} мс` : "—"}
            </span>
          </div>
        </div>
        <div className="muted mono" style={{ fontSize: "var(--text-xs)" }}>
          tabId: {tabId} · транспорт: websocket-only (Engine.IO v4 / Socket.IO v4)
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn btn--accent" disabled={!rt || echoPending} onClick={handleEcho}>
            {echoPending ? "Жду ack…" : "Эхо (commandId + ack)"}
          </button>
          <button type="button" className="btn" disabled={!rt} onClick={handleClockSync}>
            Замер смещения часов (5× RTT)
          </button>
          <button type="button" className="btn" disabled={!rt} onClick={() => rt?.forceDisconnect()}>
            Оборвать соединение
          </button>
          <button type="button" className="btn" disabled={!rt} onClick={() => rt?.enableAirplaneMode(15)}>
            Режим самолёта (15 с)
          </button>
          <button type="button" className="btn" disabled={!rt} onClick={() => rt?.corruptTokenAndReconnect()}>
            Сломать токен (авто-refresh)
          </button>
        </div>
      </div>

      <div className="grid">
        <div className="card list">
          <strong>Инъекция событий (emit / duplicate / trim-stream)</strong>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <select
              className="input"
              style={{ width: 150 }}
              value={targetNs}
              onChange={(e) => setTargetNs(e.target.value as RealtimeNamespace)}
              aria-label="Namespace получателя"
            >
              <option value="passenger">/passenger</option>
              <option value="driver">/driver</option>
              <option value="admin">/admin</option>
            </select>
            <select
              className="input"
              style={{ flex: 1, minWidth: 180 }}
              value={resolvedTargetUser}
              onChange={(e) => setTargetUserId(e.target.value)}
              aria-label="Пользователь получатель"
            >
              {users.data?.items.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.displayName ?? u.phoneMasked} ({u.roles.join(",")})
                </option>
              ))}
            </select>
          </div>
          <input
            type="text"
            className="input"
            value={emitText}
            onChange={(e) => setEmitText(e.target.value)}
            placeholder="Текст тестового события"
          />
          <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input type="checkbox" checked={duplicate} onChange={(e) => setDuplicate(e.target.checked)} />
              duplicate=true (проверка дедупликации)
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="btn btn--accent"
                disabled={!resolvedTargetUser || emit.isPending}
                onClick={() =>
                  emit.mutate({
                    ns: targetNs,
                    userId: resolvedTargetUser,
                    type: "system.notice",
                    data: { level: "info", text: emitText },
                    durable: true,
                    duplicate,
                  })
                }
              >
                Отправить событие
              </button>
              <button
                type="button"
                className="btn"
                disabled={!resolvedTargetUser || trim.isPending}
                onClick={() => trim.mutate({ ns: targetNs, userId: resolvedTargetUser, maxLen: 0 })}
              >
                Обрезать Stream (resync)
              </button>
            </div>
          </div>
        </div>

        <div className="card list">
          <strong>Искусственная задержка ack команд (тест ретрая commandId)</strong>
          <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
            Поставь 6000 мс (больше таймаута ack 5000 мс), затем нажми «Эхо» — клиент повторит с тем же commandId, а
            сервер отдаст результат из кэша rt:cmd без двойного выполнения.
          </div>
          <div className="row" style={{ gap: 8 }}>
            <input
              type="number"
              className="input"
              min={0}
              max={15000}
              step={500}
              value={delayMs}
              onChange={(e) => setDelayMs(Number(e.target.value))}
            />
            <button
              type="button"
              className="btn"
              disabled={ackDelay.isPending}
              onClick={() => ackDelay.mutate({ delayMs })}
            >
              Применить ({delayMs} мс)
            </button>
          </div>
        </div>
      </div>

      <div className="card list">
        <div className="row">
          <strong>Лента событий вкладки ({eventLog.length})</strong>
          <button type="button" className="btn" onClick={clearLog}>
            Очистить
          </button>
        </div>
        <div className="list" style={{ maxHeight: 320, overflowY: "auto", gap: 4 }}>
          {eventLog.length === 0 && <span className="muted">Событий пока нет (войдите в аккаунт для WS)</span>}
          {eventLog.map((entry) => (
            <div key={entry.id} className={`rt-log-row rt-log-row--${entry.status}`}>
              <span className="mono" style={{ minWidth: 68 }}>
                {new Date(entry.receivedAt).toLocaleTimeString("ru-RU")}
              </span>
              <span className="pill-badge mono">{entry.seq !== null ? `#${entry.seq}` : entry.direction}</span>
              <strong className="mono">{entry.type}</strong>
              <span className="muted" style={{ flex: 1 }}>
                {entry.summary}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
