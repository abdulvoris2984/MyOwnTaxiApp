import type { BroadcastAudience, NotificationItem, RealtimeNamespace, SystemNoticeLevel } from "@taxi/contracts";
import type { Sql } from "../../platform/db";

type NotificationRow = {
  id: string;
  ns: RealtimeNamespace;
  kind: string;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  createdAt: Date;
  readAt: Date | null;
};

function toItem(r: NotificationRow): NotificationItem {
  return {
    id: r.id,
    ns: r.ns,
    kind: r.kind,
    title: r.title,
    body: r.body,
    payload: r.payload ?? {},
    createdAt: r.createdAt.toISOString(),
    readAt: r.readAt ? r.readAt.toISOString() : null,
  };
}

export async function insertNotification(
  sql: Sql,
  input: {
    id: string;
    userId: string;
    ns: RealtimeNamespace;
    kind: string;
    title: string;
    body: string;
    payload?: Record<string, unknown>;
    now: Date;
  },
): Promise<NotificationItem> {
  const [row] = await sql<NotificationRow[]>`
    insert into realtime.notifications (id, user_id, ns, kind, title, body, payload, created_at)
    values (
      ${input.id}::uuid,
      ${input.userId}::uuid,
      ${input.ns},
      ${input.kind},
      ${input.title},
      ${input.body},
      ${sql.json((input.payload ?? {}) as never)},
      ${input.now}
    )
    returning id, ns, kind, title, body, payload, created_at as "createdAt", read_at as "readAt"
  `;
  if (!row) throw new Error("Не удалось вставить уведомление");
  return toItem(row);
}

export async function countUnreadNotifications(sql: Sql, userId: string, ns: RealtimeNamespace): Promise<number> {
  const [row] = await sql<{ count: string }[]>`
    select count(*)::text as count
    from realtime.notifications
    where user_id = ${userId}::uuid and ns = ${ns} and read_at is null
  `;
  return Number(row?.count ?? 0);
}

export function encodeNotifCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, "utf8").toString("base64url");
}

export function decodeNotifCursor(raw: string | undefined): { createdAt: Date; id: string } | null {
  if (!raw) return null;
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const [ts, id] = decoded.split("|");
    if (!ts || !id) return null;
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return null;
    return { createdAt: d, id };
  } catch {
    return null;
  }
}

export async function listNotifications(
  sql: Sql,
  input: { userId: string; ns: RealtimeNamespace; cursor: { createdAt: Date; id: string } | null; limit: number },
): Promise<{ items: NotificationItem[]; nextCursor: string | null }> {
  const rows = input.cursor
    ? await sql<NotificationRow[]>`
        select id, ns, kind, title, body, payload, created_at as "createdAt", read_at as "readAt"
        from realtime.notifications
        where user_id = ${input.userId}::uuid
          and ns = ${input.ns}
          and (created_at, id) < (${input.cursor.createdAt}, ${input.cursor.id}::uuid)
        order by created_at desc, id desc
        limit ${input.limit + 1}
      `
    : await sql<NotificationRow[]>`
        select id, ns, kind, title, body, payload, created_at as "createdAt", read_at as "readAt"
        from realtime.notifications
        where user_id = ${input.userId}::uuid and ns = ${input.ns}
        order by created_at desc, id desc
        limit ${input.limit + 1}
      `;

  const hasMore = rows.length > input.limit;
  const page = hasMore ? rows.slice(0, input.limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map(toItem),
    nextCursor: hasMore && last ? encodeNotifCursor(last.createdAt, last.id) : null,
  };
}

export async function markNotificationRead(
  sql: Sql,
  input: { id: string; userId: string; now: Date },
): Promise<{ ns: RealtimeNamespace } | null> {
  const [row] = await sql<{ ns: RealtimeNamespace }[]>`
    update realtime.notifications
    set read_at = coalesce(read_at, ${input.now})
    where id = ${input.id}::uuid and user_id = ${input.userId}::uuid
    returning ns
  `;
  return row ?? null;
}

export async function markAllNotificationsRead(
  sql: Sql,
  input: { userId: string; ns: RealtimeNamespace; now: Date },
): Promise<number> {
  const rows = await sql<{ id: string }[]>`
    update realtime.notifications
    set read_at = ${input.now}
    where user_id = ${input.userId}::uuid and ns = ${input.ns} and read_at is null
    returning id
  `;
  return rows.length;
}

export async function insertBroadcast(
  sql: Sql,
  input: {
    id: string;
    authorId: string;
    audience: BroadcastAudience;
    level: SystemNoticeLevel;
    text: string;
    recipientsCount: number;
    now: Date;
  },
): Promise<void> {
  await sql`
    insert into realtime.broadcasts (id, author_id, audience, level, text, created_at, recipients_count)
    values (
      ${input.id}::uuid,
      ${input.authorId}::uuid,
      ${input.audience},
      ${input.level},
      ${input.text},
      ${input.now},
      ${input.recipientsCount}
    )
  `;
}
