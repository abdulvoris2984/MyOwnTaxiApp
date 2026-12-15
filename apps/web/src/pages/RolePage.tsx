import { ROLES, type Role, RoleLayout } from "../components/RoleLayout";

/** Заглушка экрана роли. Настоящие экраны появятся в своих фазах. */
export function RolePage({ screen: role }: { screen: Role }) {
  return (
    <RoleLayout screen={role}>
      <div className="placeholder">
        <p style={{ fontSize: "var(--text-lg)", fontWeight: 700, color: "var(--color-text)" }}>{ROLES[role].title}</p>
        <p>Экран ещё не готов: {ROLES[role].phase}.</p>
      </div>
    </RoleLayout>
  );
}
