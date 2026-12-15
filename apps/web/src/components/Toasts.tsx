import { useToasts } from "../stores/toasts";

export function Toasts() {
  const toasts = useToasts((s) => s.toasts);
  const dismiss = useToasts((s) => s.dismiss);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <button
          key={t.id}
          type="button"
          className={`toast ${t.kind === "info" ? "toast--info" : ""}`}
          onClick={() => dismiss(t.id)}
          style={{ textAlign: "left", color: "inherit" }}
        >
          <strong>{t.title}</strong>
          {t.detail && <div className="muted mono">{t.detail}</div>}
        </button>
      ))}
    </div>
  );
}
