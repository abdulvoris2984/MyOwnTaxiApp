import type { UserRole } from "@taxi/contracts";
import { type ReactNode, useEffect } from "react";
import { Navigate, useLocation } from "react-router";
import { type Role, RoleLayout } from "../components/RoleLayout";
import { hasRole, useAuthStore } from "../stores/auth";
import { bootstrapSession } from "./session";

const ROLE_TITLES: Record<UserRole, string> = { passenger: "пассажира", driver: "водителя", admin: "администратора" };

/**
 * Защита маршрута. unknown — ещё спрашиваем сервер (заставка, чтобы не мигал экран входа);
 * не вошли — на /login с возвратом обратно; нет нужной роли — понятное объяснение вместо пустого экрана.
 */
export function AuthGate({
  requireRole: role,
  screen,
  children,
}: {
  requireRole?: UserRole;
  screen?: Role;
  children: ReactNode;
}) {
  const status = useAuthStore((s) => s.status);
  const user = useAuthStore((s) => s.user);
  const location = useLocation();
  // Обычно сессию проверяет App при загрузке. Но если состояние снова «unknown» (например, Vite HMR
  // подменил модуль стора при правке кода) — спросим сервер сами; повторный вызов безопасен (single-flight).
  useEffect(() => {
    if (status === "unknown") void bootstrapSession();
  }, [status]);

  if (status === "unknown") {
    return (
      <div className="auth-splash" role="status" aria-live="polite">
        <span className="auth-splash__logo">YC</span>
        Проверяю сессию…
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  if (role && !hasRole(user, role)) {
    return (
      <RoleLayout screen={screen ?? "dev"}>
        <div className="placeholder">
          <p style={{ fontSize: "var(--text-lg)", fontWeight: 700, color: "var(--color-text)" }}>Нет доступа</p>
          <p>
            Этот раздел — для {ROLE_TITLES[role]}. У вашего аккаунта роли: {user.roles.join(", ")}.
          </p>
        </div>
      </RoleLayout>
    );
  }
  return <>{children}</>;
}
