import { Navigate } from "react-router";
import { isApiError } from "../../api/errors";
import { useDriverProfile } from "../../api/identity";
import { hasRole, useAuthStore } from "../../stores/auth";
import { DriverScreen } from "../DriverScreen";
import { firstIncompleteStep } from "./labels";

/**
 * Вход в раздел водителя. Роль driver ≠ «может работать»: на карту пускаем только с одобренным профилем,
 * иначе — мастер онбординга (черновик / отклонён) или экран статуса (на проверке / приостановлен).
 */
export function DriverHome() {
  const user = useAuthStore((s) => s.user);
  const profile = useDriverProfile();

  if (!hasRole(user, "driver")) return <Navigate to="/driver/onboarding/profile" replace />;
  if (profile.isLoading) {
    return (
      <div className="auth-splash" role="status">
        Загружаю профиль водителя…
      </div>
    );
  }
  if (profile.isError) {
    if (isApiError(profile.error, "NOT_FOUND")) return <Navigate to="/driver/onboarding/profile" replace />;
    return <div className="auth-splash">Не удалось загрузить профиль: {profile.error.message}</div>;
  }
  const status = profile.data?.status;
  if (status === "approved") return <DriverScreen />;
  if (status === "pending_review" || status === "suspended") return <Navigate to="/driver/status" replace />;
  return <Navigate to={`/driver/onboarding/${firstIncompleteStep(profile.data)}`} replace />;
}
