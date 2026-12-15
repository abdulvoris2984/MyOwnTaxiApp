import type { DevUser } from "@taxi/contracts";
import type { Sql } from "../../platform/db";

export async function findUserById(sql: Sql, id: string): Promise<DevUser | null> {
  const [row] = await sql<DevUser[]>`
    select
      id,
      display_name as "displayName",
      role
    from identity.users
    where id = ${id}::uuid
    limit 1
  `;
  return row ?? null;
}

export async function listUsers(sql: Sql): Promise<DevUser[]> {
  return sql<DevUser[]>`
    select
      id,
      display_name as "displayName",
      role
    from identity.users
    order by
      case role when 'passenger' then 1 when 'driver' then 2 else 3 end,
      id
  `;
}
