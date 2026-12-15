import type { ReactNode } from "react";
import { Link } from "react-router";
import { ThemeToggle } from "./ThemeToggle";

export type Role = "passenger" | "driver" | "sim" | "dev";

export const ROLES: Record<Role, { title: string; color: string; phase: string }> = {
  passenger: { title: "Пассажир", color: "var(--role-passenger)", phase: "карта — Фаза 1, заказ — Фаза 7" },
  driver: { title: "Водитель", color: "var(--role-driver)", phase: "вход — Фаза 4, на линии — Фаза 6" },
  sim: { title: "Симулятор", color: "var(--role-sim)", phase: "боты — Фаза 6" },
  dev: { title: "Dev-панель", color: "var(--role-dev)", phase: "инструменты появляются в каждой фазе" },
};

/**
 * Цветная шапка роли — чтобы с одного взгляда отличать окна пассажира, водителя и симулятора.
 * fullBleed — содержимое на всю оставшуюся высоту окна (для карты).
 */
export function RoleLayout({
  screen: role,
  children,
  fullBleed = false,
}: {
  screen: Role;
  children?: ReactNode;
  fullBleed?: boolean;
}) {
  const meta = ROLES[role];
  return (
    <div className={fullBleed ? "screen screen--full" : "screen"}>
      <header className="topbar" style={{ background: meta.color }}>
        <h1 className="topbar__title">YandexClone · {meta.title}</h1>
        <nav style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <Link to="/">Лаунчер</Link>
          <ThemeToggle />
        </nav>
      </header>
      {fullBleed ? <main className="screen__body">{children}</main> : <main className="page">{children}</main>}
    </div>
  );
}
