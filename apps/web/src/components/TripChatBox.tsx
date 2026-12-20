import { useEffect, useState } from "react";
import { useMarkChatRead, useSendTripChat, useTripChat } from "../api/trip";
import { useRealtimeEvent } from "../realtime/RealtimeProvider";

const QUICK_REPLIES_PASSENGER = ["Выхожу", "Буду через 2 минуты", "Подъезжайте к подъезду"];
const QUICK_REPLIES_DRIVER = ["Я на месте", "Подъезжаю через 2 мин", "Не могу проехать во двор"];

export function TripChatBox({ orderId, viewerRole }: { orderId: string; viewerRole: "passenger" | "driver" }) {
  const chat = useTripChat(orderId, true);
  const send = useSendTripChat(orderId);
  const markRead = useMarkChatRead(orderId);
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);

  useRealtimeEvent("chat.message.created", (raw) => {
    const p = raw as { orderId?: string };
    if (p.orderId === orderId) void chat.refetch();
  });

  useRealtimeEvent("chat.receipt", (raw) => {
    const p = raw as { orderId?: string };
    if (p.orderId === orderId) void chat.refetch();
  });

  const items = chat.data?.items ?? [];
  const unreadIncoming = items.filter((m) => m.senderRole !== viewerRole && !m.readAt);

  useEffect(() => {
    if (!open || unreadIncoming.length === 0) return;
    const last = unreadIncoming[unreadIncoming.length - 1];
    if (last && !markRead.isPending) {
      markRead.mutate(last.id);
    }
  }, [open, unreadIncoming, markRead]);

  function submitMessage(msgText: string) {
    const trimmed = msgText.trim();
    if (!trimmed) return;
    send.mutate({ id: crypto.randomUUID(), text: trimmed }, { onSuccess: () => setText("") });
  }

  const quickReplies = viewerRole === "passenger" ? QUICK_REPLIES_PASSENGER : QUICK_REPLIES_DRIVER;

  return (
    <div className="card list" style={{ gap: 6 }}>
      <div className="row">
        <strong>
          Чат{" "}
          {unreadIncoming.length > 0 ? (
            <span className="pill-badge pill-badge--ok">{unreadIncoming.length}</span>
          ) : null}
        </strong>
        <button type="button" className="btn" onClick={() => setOpen((v) => !v)}>
          {open ? "Свернуть" : `Открыть (${items.length})`}
        </button>
      </div>

      {open && (
        <>
          <div className="list" style={{ maxHeight: 160, overflowY: "auto", gap: 4 }}>
            {items.length === 0 ? (
              <div className="muted" style={{ fontSize: "var(--text-xs)" }}>
                Сообщений пока нет
              </div>
            ) : (
              items.map((m) => {
                const mine = m.senderRole === viewerRole;
                return (
                  <div
                    key={m.id}
                    style={{
                      alignSelf: mine ? "flex-end" : "flex-start",
                      background: mine
                        ? "var(--accent-soft, rgba(255,204,0,0.18))"
                        : "var(--bg-muted, rgba(128,128,128,0.12))",
                      padding: "4px 8px",
                      borderRadius: 8,
                      fontSize: "var(--text-xs)",
                      maxWidth: "85%",
                    }}
                  >
                    <div>{m.text}</div>
                    <div className="muted mono" style={{ fontSize: 10, textAlign: "right" }}>
                      {new Date(m.createdAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
                      {mine ? (m.readAt ? " ✓✓" : " ✓") : ""}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {quickReplies.map((q) => (
              <button
                key={q}
                type="button"
                className="btn"
                style={{ fontSize: "var(--text-xs)", padding: "2px 8px" }}
                disabled={send.isPending}
                onClick={() => submitMessage(q)}
              >
                {q}
              </button>
            ))}
          </div>

          <form
            className="row"
            style={{ gap: 6 }}
            onSubmit={(e) => {
              e.preventDefault();
              submitMessage(text);
            }}
          >
            <input
              className="input"
              placeholder="Написать сообщение…"
              maxLength={1000}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <button type="submit" className="btn btn--accent" disabled={send.isPending || !text.trim()}>
              →
            </button>
          </form>
        </>
      )}
    </div>
  );
}
