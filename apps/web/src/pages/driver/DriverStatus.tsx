import { Link, Navigate } from "react-router";
import { useDriverProfile, useWithdrawProfile } from "../../api/identity";
import { RoleLayout } from "../../components/RoleLayout";
import { toastError } from "../../stores/toasts";
import { STATUS_LABELS } from "./labels";

/** Экран статуса заявки. Пока «на проверке» — опрос раз в 5 с (в Фазе 5 придёт событие по WebSocket). */
export function DriverStatus() {
  const profile = useDriverProfile();
  const withdraw = useWithdrawProfile();
  const p = profile.data;

  if (profile.isLoading) return <div className="auth-splash">Загружаю статус…</div>;
  if (!p) return <Navigate to="/driver/onboarding/profile" replace />;
  if (p.status === "approved") return <Navigate to="/driver" replace />;
  if (p.status === "draft") return <Navigate to="/driver/onboarding/review" replace />;

  return (
    <RoleLayout screen="driver">
      <div className="auth-page">
        <div className="card auth-card list">
          <span className={`badge ${p.status === "pending_review" ? "" : "badge--bad"}`}>
            {STATUS_LABELS[p.status]}
          </span>
          {p.status === "pending_review" && (
            <>
              <h2 className="auth-card__title">Заявка на проверке</h2>
              <div className="muted">
                Администратор проверит документы. Страница обновится сама, как только будет решение.
              </div>
              <button
                type="button"
                className="btn"
                disabled={withdraw.isPending}
                onClick={() => withdraw.mutate(p.version, { onError: (e) => toastError(e) })}
              >
                Отозвать заявку и исправить
              </button>
            </>
          )}
          {p.status === "rejected" && (
            <>
              <h2 className="auth-card__title">Заявка отклонена</h2>
              <div>
                Причина: <strong>{p.rejectReason ?? "не указана"}</strong>
              </div>
              <Link className="btn btn--accent" to="/driver/onboarding/profile">
                Исправить заявку
              </Link>
            </>
          )}
          {p.status === "suspended" && (
            <>
              <h2 className="auth-card__title">Доступ приостановлен</h2>
              <div className="muted">
                Чаще всего — истёк срок водительского удостоверения или документов. Обратитесь в поддержку, чтобы
                обновить документы.
              </div>
            </>
          )}
        </div>
      </div>
    </RoleLayout>
  );
}
