import type { PublicUser, UserRole, UserStatus } from "@taxi/contracts";
import type { Sql } from "../../platform/db";
import { maskPhone } from "./phone";

export type UserRecord = {
  id: string;
  displayName: string | null;
  phoneE164: string | null;
  status: UserStatus;
  createdAt: Date;
  roles: UserRole[];
};

const ROLE_ORDER: Record<UserRole, number> = { passenger: 1, driver: 2, admin: 3 };
const sortRoles = (roles: UserRole[]) => [...roles].sort((a, b) => ROLE_ORDER[a] - ROLE_ORDER[b]);

export function toPublicUser(u: UserRecord): PublicUser {
  return { id: u.id, displayName: u.displayName, roles: sortRoles(u.roles), phoneMasked: maskPhone(u.phoneE164) };
}

type Row = Omit<UserRecord, "roles"> & { roles: UserRole[] | null };
const fromRow = (r: Row): UserRecord => ({ ...r, roles: sortRoles(r.roles ?? []) });

/** Роли — из identity.user_roles (шаг expand/contract, ADR 0023): колонки users.role больше нет. */
export async function findUserById(sql: Sql, id: string): Promise<UserRecord | null> {
  const [row] = await sql<Row[]>`
    select
      u.id,
      u.display_name as "displayName",
      u.phone_e164 as "phoneE164",
      u.status,
      u.created_at as "createdAt",
      array(select r.role from identity.user_roles r where r.user_id = u.id) as roles
    from identity.users u
    where u.id = ${id}::uuid
    limit 1
  `;
  return row ? fromRow(row) : null;
}

/** Сидированные и все остальные пользователи — для кнопок быстрого входа в dev-панели. */
export async function listUsers(sql: Sql, limit = 50): Promise<UserRecord[]> {
  const rows = await sql<Row[]>`
    select
      u.id,
      u.display_name as "displayName",
      u.phone_e164 as "phoneE164",
      u.status,
      u.created_at as "createdAt",
      array(select r.role from identity.user_roles r where r.user_id = u.id) as roles
    from identity.users u
    where u.status <> 'deleted'
    order by u.id
    limit ${limit}
  `;
  return rows.map(fromRow);
}

/**
 * Регистрация = вход. Новый номер → пользователь с ролью passenger.
 * Гонка «первый вход одного номера из двух вкладок»: UNIQUE (phone_e164) + ON CONFLICT DO NOTHING.
 * Второй INSERT дождётся коммита первого, ничего не вставит и прочитает уже созданную строку.
 * Пользователь и роль создаются в ОДНОЙ транзакции — иначе соседний запрос увидел бы пользователя без ролей.
 */
export async function upsertUserByPhone(
  sql: Sql,
  input: { id: string; phoneE164: string; now: Date },
): Promise<{ user: UserRecord; isNew: boolean }> {
  const isNew = await sql.begin(async (tx) => {
    const q = tx as unknown as Sql;
    const inserted = await q<{ id: string }[]>`
      insert into identity.users (id, phone_e164, status, created_at, updated_at)
      values (${input.id}::uuid, ${input.phoneE164}, 'active', ${input.now}, ${input.now})
      on conflict (phone_e164) do nothing
      returning id
    `;
    if (inserted.length === 0) return false;
    await q`
      insert into identity.user_roles (user_id, role, granted_at)
      values (${input.id}::uuid, 'passenger', ${input.now})
    `;
    return true;
  });

  const [row] = await sql<Row[]>`
    select
      u.id,
      u.display_name as "displayName",
      u.phone_e164 as "phoneE164",
      u.status,
      u.created_at as "createdAt",
      array(select r.role from identity.user_roles r where r.user_id = u.id) as roles
    from identity.users u
    where u.phone_e164 = ${input.phoneE164}
  `;
  if (!row) throw new Error("пользователь исчез сразу после upsert");
  return { user: fromRow(row), isNew };
}

export async function updateDisplayName(sql: Sql, userId: string, displayName: string, now: Date): Promise<void> {
  await sql`
    update identity.users set display_name = ${displayName}, updated_at = ${now}
    where id = ${userId}::uuid
  `;
}

/** Выдать роль. true — роль новая (стоит записать событие role_granted). */
export async function grantRole(
  sql: Sql,
  input: { userId: string; role: UserRole; grantedBy: string | null; now: Date },
): Promise<boolean> {
  const rows = await sql`
    insert into identity.user_roles (user_id, role, granted_at, granted_by)
    values (${input.userId}::uuid, ${input.role}, ${input.now}, ${input.grantedBy})
    on conflict (user_id, role) do nothing
    returning user_id
  `;
  return rows.length > 0;
}

export async function setUserStatus(
  sql: Sql,
  input: { userId: string; status: UserStatus; reason: string | null; now: Date },
): Promise<boolean> {
  const rows = await sql`
    update identity.users
    set status = ${input.status}, blocked_reason = ${input.reason}, updated_at = ${input.now}
    where id = ${input.userId}::uuid
    returning id
  `;
  return rows.length > 0;
}

/** Список активных userId по роли (или всех активных пользователей) — для рассылок модуля realtime (ADR 0001). */
export async function listActiveUserIdsByRole(sql: Sql, role?: UserRole): Promise<string[]> {
  if (!role) {
    const rows = await sql<{ id: string }[]>`
      select id from identity.users where status = 'active' order by id
    `;
    return rows.map((r) => r.id);
  }
  const rows = await sql<{ id: string }[]>`
    select distinct u.id
    from identity.users u
    join identity.user_roles r on r.user_id = u.id
    where u.status = 'active' and r.role = ${role}
    order by u.id
  `;
  return rows.map((r) => r.id);
}
