import type { Sql } from "./db";

/** Журнал запусков: запись при старте, отметка при корректной остановке. Нет stopped_at — был крэш. */
export async function recordStart(
  sql: Sql,
  entry: { id: string; instanceId: string; version: string; gitSha: string | null },
): Promise<void> {
  await sql`
    insert into ops.boot_log (id, instance_id, version, git_sha)
    values (${entry.id}, ${entry.instanceId}, ${entry.version}, ${entry.gitSha})
  `;
}

export async function recordStop(sql: Sql, id: string, reason: string): Promise<void> {
  await sql`
    update ops.boot_log set stopped_at = now(), stop_reason = ${reason}
    where id = ${id}
  `;
}
