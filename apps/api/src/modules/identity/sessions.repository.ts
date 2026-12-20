import type { Sql } from "../../platform/db";

export type RevokeReason = "logout" | "reuse_detected" | "admin_block" | "user_revoked";

export type SessionInsert = {
  id: string;
  userId: string;
  deviceName: string | null;
  userAgent: string | null;
  ip: string | null;
  now: Date;
  absoluteExpiresAt: Date;
};

export type RefreshInsert = {
  id: string;
  sessionId: string;
  tokenHash: Buffer;
  parentId: string | null;
  now: Date;
  expiresAt: Date;
};

export async function insertSession(sql: Sql, s: SessionInsert): Promise<void> {
  await sql`
    insert into identity.sessions (id, user_id, device_name, user_agent, ip, created_at, last_seen_at, absolute_expires_at)
    values (${s.id}::uuid, ${s.userId}::uuid, ${s.deviceName}, ${s.userAgent}, ${s.ip}::inet, ${s.now}, ${s.now}, ${s.absoluteExpiresAt})
  `;
}

export async function insertRefreshToken(sql: Sql, t: RefreshInsert): Promise<void> {
  await sql`
    insert into identity.refresh_tokens (id, session_id, token_hash, parent_id, created_at, expires_at)
    values (${t.id}::uuid, ${t.sessionId}::uuid, ${t.tokenHash}, ${t.parentId}, ${t.now}, ${t.expiresAt})
  `;
}

export type RefreshLookup = {
  tokenId: string;
  sessionId: string;
  userId: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  sessionRevokedAt: Date | null;
  sessionAbsoluteExpiresAt: Date;
};

/**
 * Найти refresh-токен по SHA-256 и ЗАБЛОКИРОВАТЬ строку до конца транзакции (FOR UPDATE).
 * Два параллельных refresh с одним cookie выстроятся в очередь: второй увидит used_at первого.
 */
export async function findRefreshForUpdate(sql: Sql, tokenHash: Buffer): Promise<RefreshLookup | null> {
  const [row] = await sql<RefreshLookup[]>`
    select
      rt.id as "tokenId",
      rt.session_id as "sessionId",
      s.user_id as "userId",
      rt.expires_at as "expiresAt",
      rt.used_at as "usedAt",
      rt.revoked_at as "revokedAt",
      s.revoked_at as "sessionRevokedAt",
      s.absolute_expires_at as "sessionAbsoluteExpiresAt"
    from identity.refresh_tokens rt
    join identity.sessions s on s.id = rt.session_id
    where rt.token_hash = ${tokenHash}
    for update of rt
  `;
  return row ?? null;
}

/** Погасить токен ротацией. Условие used_at IS NULL — вторая линия защиты от двойного погашения. */
export async function markRefreshUsed(sql: Sql, tokenId: string, now: Date): Promise<boolean> {
  const rows = await sql`
    update identity.refresh_tokens set used_at = ${now}
    where id = ${tokenId}::uuid and used_at is null and revoked_at is null
    returning id
  `;
  return rows.length > 0;
}

export async function touchSession(sql: Sql, sessionId: string, now: Date): Promise<void> {
  await sql`update identity.sessions set last_seen_at = ${now} where id = ${sessionId}::uuid`;
}

/** Отозвать сессию и всё её «семейство» refresh-токенов. Возвращает true, если сессия была активна. */
export async function revokeSession(sql: Sql, sessionId: string, reason: RevokeReason, now: Date): Promise<boolean> {
  return sql.begin(async (tx) => {
    const q = tx as unknown as Sql;
    const rows = await q`
      update identity.sessions set revoked_at = ${now}, revoke_reason = ${reason}
      where id = ${sessionId}::uuid and revoked_at is null
      returning id
    `;
    await q`
      update identity.refresh_tokens set revoked_at = ${now}
      where session_id = ${sessionId}::uuid and revoked_at is null
    `;
    return rows.length > 0;
  });
}

/** Отозвать все активные сессии пользователя (кроме exceptSessionId). Возвращает id отозванных — для denylist. */
export async function revokeUserSessions(
  sql: Sql,
  input: { userId: string; reason: RevokeReason; now: Date; exceptSessionId?: string | null },
): Promise<string[]> {
  return sql.begin(async (tx) => {
    const q = tx as unknown as Sql;
    const rows = await q<{ id: string }[]>`
      update identity.sessions set revoked_at = ${input.now}, revoke_reason = ${input.reason}
      where user_id = ${input.userId}::uuid
        and revoked_at is null
        and (${input.exceptSessionId ?? null}::uuid is null or id <> ${input.exceptSessionId ?? null}::uuid)
      returning id
    `;
    const ids = rows.map((r) => r.id);
    if (ids.length > 0) {
      await q`
        update identity.refresh_tokens set revoked_at = ${input.now}
        where session_id = any(${ids}::uuid[]) and revoked_at is null
      `;
    }
    return ids;
  });
}

export type SessionRow = {
  id: string;
  userId: string;
  deviceName: string | null;
  userAgent: string | null;
  ip: string | null;
  createdAt: Date;
  lastSeenAt: Date;
};

export async function listActiveSessions(sql: Sql, userId: string, now: Date): Promise<SessionRow[]> {
  return sql<SessionRow[]>`
    select
      id,
      user_id as "userId",
      device_name as "deviceName",
      user_agent as "userAgent",
      host(ip) as ip,
      created_at as "createdAt",
      last_seen_at as "lastSeenAt"
    from identity.sessions
    where user_id = ${userId}::uuid and revoked_at is null and absolute_expires_at > ${now}
    order by last_seen_at desc
  `;
}

export async function findSessionOwner(sql: Sql, sessionId: string): Promise<string | null> {
  const [row] = await sql<{ userId: string }[]>`
    select user_id as "userId" from identity.sessions where id = ${sessionId}::uuid
  `;
  return row?.userId ?? null;
}

/** Источник истины об отзыве — PostgreSQL. Используется, когда Redis с denylist недоступен. */
export async function isSessionRevokedInDb(sql: Sql, sessionId: string): Promise<boolean> {
  const [row] = await sql<{ revoked: boolean }[]>`
    select (revoked_at is not null) as revoked from identity.sessions where id = ${sessionId}::uuid
  `;
  return row ? row.revoked : true;
}

/** Фоновая чистка: погашенные и просроченные refresh-токены старше недели больше не нужны. */
export async function deleteStaleRefreshTokens(sql: Sql, now: Date): Promise<number> {
  const rows = await sql`
    delete from identity.refresh_tokens
    where expires_at < ${new Date(now.getTime() - 7 * 86_400_000)}
    returning id
  `;
  return rows.length;
}
