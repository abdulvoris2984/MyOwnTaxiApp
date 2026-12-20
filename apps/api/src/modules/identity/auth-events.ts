import type { AuthEventItem } from "@taxi/contracts";
import type { Sql } from "../../platform/db";

export type AuthEventType =
  | "otp_requested"
  | "otp_failed"
  | "otp_verified"
  | "login"
  | "dev_login"
  | "refresh"
  | "refresh_reuse_detected"
  | "logout"
  | "session_revoked"
  | "role_granted"
  | "driver_status_changed"
  | "user_blocked"
  | "user_unblocked";

export type RequestMeta = { ip: string | null; userAgent: string | null };

export type AuthEventInput = {
  type: AuthEventType;
  userId?: string | null;
  phoneMasked?: string | null;
  meta?: Record<string, unknown>;
  request?: RequestMeta;
  at: Date;
};

/** Журнал событий безопасности (identity.auth_events). Полный телефон, коды и токены сюда не пишем. */
export async function recordAuthEvent(sql: Sql, e: AuthEventInput): Promise<void> {
  await sql`
    insert into identity.auth_events (user_id, type, phone_masked, ip, user_agent, meta, created_at)
    values (
      ${e.userId ?? null},
      ${e.type},
      ${e.phoneMasked ?? null},
      ${e.request?.ip ?? null}::inet,
      ${e.request?.userAgent?.slice(0, 300) ?? null},
      ${sql.json((e.meta ?? {}) as Parameters<Sql["json"]>[0])},
      ${e.at}
    )
  `;
}

export async function listUserAuthEvents(sql: Sql, userId: string, limit = 30): Promise<AuthEventItem[]> {
  const rows = await sql<{ id: string; type: string; createdAt: Date; meta: Record<string, unknown> }[]>`
    select id::text as id, type, created_at as "createdAt", meta
    from identity.auth_events
    where user_id = ${userId}::uuid
    order by created_at desc, id desc
    limit ${limit}
  `;
  return rows.map((r) => ({ id: Number(r.id), type: r.type, createdAt: r.createdAt.toISOString(), meta: r.meta }));
}

export async function countAuthEvents(sql: Sql, input: { userId?: string; type: AuthEventType }): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    select count(*)::int as n from identity.auth_events
    where type = ${input.type} and (${input.userId ?? null}::uuid is null or user_id = ${input.userId ?? null}::uuid)
  `;
  return row?.n ?? 0;
}
