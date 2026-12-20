import type { AdminDriverDetails } from "@taxi/contracts";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { isApiError } from "../../api/errors";
import { type AdminAction, useAdminAction, useAdminDriver, useBlockUser, useDocumentUrl } from "../../api/identity";
import { RoleLayout } from "../../components/RoleLayout";
import { toastError, useToasts } from "../../stores/toasts";
import { CLASS_OPTIONS, DOCUMENT_LABELS, STATUS_LABELS } from "../driver/labels";

function DocumentView({ id, mimeType, title }: { id: string; mimeType: string; title: string }) {
  const { url, isError } = useDocumentUrl(id);
  if (isError) return <div className="muted">файл недоступен</div>;
  if (!url) return <div className="doc-thumb doc-thumb--loading doc-thumb--lg" />;
  if (mimeType === "application/pdf") {
    return (
      <a className="doc-thumb doc-thumb--pdf doc-thumb--lg" href={url} target="_blank" rel="noreferrer">
        Открыть PDF ↗
      </a>
    );
  }
  return (
    <a href={url} target="_blank" rel="noreferrer">
      <img className="doc-thumb doc-thumb--lg" src={url} alt={title} />
    </a>
  );
}

function Actions({ details }: { details: AdminDriverDetails }) {
  const { profile, user } = details;
  const action = useAdminAction(profile.userId);
  const block = useBlockUser(profile.userId);
  const current = profile.vehicles.find((v) => v.isCurrent);
  const [vehicleClass, setVehicleClass] = useState(current?.vehicleClass ?? "econom");
  const [reason, setReason] = useState("");
  const [blockReason, setBlockReason] = useState("");

  const run = (a: AdminAction) =>
    action.mutate(a, {
      onError: (err) => {
        // Оптимистичная блокировка: другой админ (или сам водитель) успел изменить заявку
        if (isApiError(err, "CONCURRENT_MODIFICATION") || isApiError(err, "INVALID_STATE_TRANSITION")) {
          useToasts.getState().push({
            kind: "info",
            title: "Заявку уже изменили",
            detail: "Показываю свежие данные — проверьте и повторите",
          });
        } else {
          toastError(err);
        }
      },
      onSuccess: () => setReason(""),
    });

  return (
    <div className="card list">
      <h3 className="section-title">Решение · версия {profile.version}</h3>
      {profile.status === "pending_review" && (
        <>
          <label className="field">
            <span>Класс для текущей машины</span>
            <select className="input" value={vehicleClass} onChange={(e) => setVehicleClass(e.target.value)}>
              {CLASS_OPTIONS.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.title} — {c.hint}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn--accent"
            disabled={action.isPending}
            onClick={() => run({ kind: "approve", version: profile.version, vehicleClass })}
          >
            Одобрить
          </button>
          <label className="field">
            <span>Причина отказа (увидит водитель)</span>
            <textarea
              className="input"
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Нечитаемое фото прав"
            />
          </label>
          <button
            type="button"
            className="btn"
            disabled={action.isPending || reason.trim().length < 3}
            onClick={() => run({ kind: "reject", version: profile.version, reason: reason.trim() })}
          >
            Отклонить
          </button>
        </>
      )}
      {profile.status === "approved" && (
        <>
          <input
            className="input"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Причина приостановки"
          />
          <button
            type="button"
            className="btn"
            disabled={action.isPending}
            onClick={() => run({ kind: "suspend", version: profile.version, reason: reason.trim() || undefined })}
          >
            Приостановить
          </button>
        </>
      )}
      {profile.status === "suspended" && (
        <button
          type="button"
          className="btn btn--accent"
          disabled={action.isPending}
          onClick={() => run({ kind: "reinstate", version: profile.version })}
        >
          Восстановить
        </button>
      )}
      {(profile.status === "draft" || profile.status === "rejected") && (
        <div className="muted">Ждём действий водителя.</div>
      )}

      <hr className="divider" />
      {user.status === "active" && (
        <input
          className="input"
          value={blockReason}
          onChange={(e) => setBlockReason(e.target.value)}
          placeholder="Причина блокировки аккаунта"
          aria-label="Причина блокировки аккаунта"
        />
      )}
      <div className="row">
        <span>
          Аккаунт:{" "}
          <span className={`badge ${user.status === "active" ? "badge--ok" : "badge--bad"}`}>{user.status}</span>
        </span>
        {user.status === "active" ? (
          <button
            type="button"
            className="btn btn--danger"
            disabled={block.isPending || blockReason.trim().length < 3}
            title="Все сессии пользователя завершатся сразу"
            onClick={() =>
              block.mutate(
                { block: true, reason: blockReason.trim() },
                { onError: toastError, onSuccess: () => setBlockReason("") },
              )
            }
          >
            Заблокировать
          </button>
        ) : (
          <button
            type="button"
            className="btn"
            disabled={block.isPending}
            onClick={() => block.mutate({ block: false }, { onError: toastError })}
          >
            Разблокировать
          </button>
        )}
      </div>
      {block.data && block.data.status === "blocked" && (
        <div className="muted">Отозвано сессий: {block.data.revokedSessions}</div>
      )}
    </div>
  );
}

/** Карточка водителя для админа: профиль, машины, документы (через авторизованный blob), журнал, решения. */
export function AdminDriverCard() {
  const { userId = "" } = useParams();
  const details = useAdminDriver(userId);
  const d = details.data;

  return (
    <RoleLayout screen="admin">
      <Link to="/admin">← к очереди</Link>
      {details.isLoading && <div className="muted">Загружаю…</div>}
      {details.isError && <div className="form-error">{details.error.message}</div>}
      {d && (
        <div className="admin-card">
          <div className="list">
            <div className="card list">
              <div className="row">
                <h2 style={{ margin: 0 }}>
                  {d.profile.firstName} {d.profile.lastName}
                </h2>
                <span className="badge">{STATUS_LABELS[d.profile.status]}</span>
              </div>
              <div className="muted">
                {d.user.phoneMasked} · права •••{d.profile.licenseNumberLast4 ?? "—"} до{" "}
                {d.profile.licenseExpiresAt ?? "—"}
              </div>
              {d.profile.rejectReason && <div className="banner banner--bad">Отклонено: {d.profile.rejectReason}</div>}
              {d.profile.missing.length > 0 && (
                <div className="banner banner--warn">Не хватает: {d.profile.missing.join(", ")}</div>
              )}
              {d.profile.vehicles.map((v) => (
                <div key={v.id}>
                  <span className="plate">{v.plateDisplay}</span> {v.make} {v.model}, {v.year}, {v.color}, мест{" "}
                  {v.seats} · {v.vehicleClass}
                  {v.isCurrent && <span className="badge badge--ok"> текущий</span>}
                </div>
              ))}
            </div>

            <div className="doc-grid">
              {d.profile.documents.map((doc) => (
                <div key={doc.id} className="card doc-card">
                  <div className="doc-card__head">
                    <strong>{DOCUMENT_LABELS[doc.kind]}</strong>
                    <span className="badge">{doc.status}</span>
                  </div>
                  <DocumentView id={doc.id} mimeType={doc.mimeType} title={DOCUMENT_LABELS[doc.kind]} />
                  <div className="muted">
                    {doc.mimeType} · {(doc.sizeBytes / 1024).toFixed(1)} КБ
                    {doc.expiresAt ? ` · до ${doc.expiresAt}` : ""}
                  </div>
                </div>
              ))}
            </div>

            <div className="card list">
              <h3 className="section-title">Журнал безопасности</h3>
              {d.events.map((e) => (
                <div key={e.id} className="event-row">
                  <code>{e.type}</code> <span className="muted">{new Date(e.createdAt).toLocaleString("ru-RU")}</span>
                  {Object.keys(e.meta).length > 0 && (
                    <div className="mono muted event-row__meta">{JSON.stringify(e.meta)}</div>
                  )}
                </div>
              ))}
            </div>
          </div>
          <Actions details={d} />
        </div>
      )}
    </RoleLayout>
  );
}
