/**
 * Роль по хосту вкладки (ADR 0021): passenger.localhost → пассажир, driver.localhost и driver2.localhost → водитель,
 * admin.localhost → админ. Обычный localhost — лаунчер, симулятор и dev-панель.
 */
export type HostRole = "passenger" | "driver" | "admin";

export function hostRole(hostname: string = window.location.hostname): HostRole | null {
  if (!hostname.endsWith(".localhost")) return null;
  const sub = hostname.slice(0, -".localhost".length);
  if (sub === "passenger") return "passenger";
  if (/^driver\d*$/.test(sub)) return "driver";
  if (sub === "admin") return "admin";
  return null;
}

/** Адрес той же страницы на другом поддомене *.localhost (порт сохраняем). */
export function roleHostUrl(subdomain: string | null, path: string): string {
  const { protocol, port } = window.location;
  const host = subdomain ? `${subdomain}.localhost` : "localhost";
  return `${protocol}//${host}${port ? `:${port}` : ""}${path}`;
}

export const HOME_BY_ROLE: Record<HostRole, string> = {
  passenger: "/passenger",
  driver: "/driver",
  admin: "/admin",
};
