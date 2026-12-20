import type { UserRole } from "@taxi/contracts";

/**
 * Права — статическая карта «роль → набор прав» в коде (ADR 0022).
 * Прав мало, они меняются вместе с кодом и проверяются тестами; динамический RBAC в БД понадобится,
 * только когда роли придётся настраивать без релиза.
 */
export const PERMISSIONS = [
  "quotes:create",
  "orders:create",
  "places:manage",
  "driver:shift",
  "driver:profile",
  "drivers:review",
  "users:block",
  "realtime:broadcast",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Readonly<Record<UserRole, readonly Permission[]>> = {
  passenger: ["quotes:create", "orders:create", "places:manage"],
  driver: ["driver:shift", "driver:profile"],
  admin: ["drivers:review", "users:block", "realtime:broadcast"],
};

export function hasPermission(roles: readonly UserRole[], permission: Permission): boolean {
  return roles.some((role) => ROLE_PERMISSIONS[role].includes(permission));
}
