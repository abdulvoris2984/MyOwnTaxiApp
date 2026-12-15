import type { FeatureFlag, FeatureFlagUpdate } from "@taxi/contracts";
import type { Sql } from "../../platform/db";

type Row = {
  key: string;
  enabled: boolean;
  payload: Record<string, unknown>;
  description: string | null;
  updatedAt: Date;
};

const toFlag = (r: Row): FeatureFlag => ({
  key: r.key,
  enabled: r.enabled,
  payload: r.payload,
  description: r.description,
  updatedAt: r.updatedAt.toISOString(),
});

export async function listFlags(sql: Sql): Promise<FeatureFlag[]> {
  const rows = await sql<Row[]>`
    select key, enabled, payload, description, updated_at as "updatedAt"
    from ops.feature_flags
    order by key
  `;
  return rows.map(toFlag);
}

export async function getFlag(sql: Sql, key: string): Promise<FeatureFlag | null> {
  const [row] = await sql<Row[]>`
    select key, enabled, payload, description, updated_at as "updatedAt"
    from ops.feature_flags
    where key = ${key}
  `;
  return row ? toFlag(row) : null;
}

/** Создать или обновить флаг (upsert). Не переданные payload/description сохраняют прежние значения. */
export async function upsertFlag(sql: Sql, key: string, input: FeatureFlagUpdate): Promise<FeatureFlag> {
  const payload = input.payload ? sql.json(input.payload as Parameters<Sql["json"]>[0]) : null;
  const [row] = await sql<Row[]>`
    insert into ops.feature_flags (key, enabled, payload, description)
    values (${key}, ${input.enabled}, coalesce(${payload}::jsonb, '{}'::jsonb), ${input.description ?? null})
    on conflict (key) do update set
      enabled     = excluded.enabled,
      payload     = coalesce(${payload}::jsonb, ops.feature_flags.payload),
      description = coalesce(${input.description ?? null}, ops.feature_flags.description),
      updated_at  = now()
    returning key, enabled, payload, description, updated_at as "updatedAt"
  `;
  if (!row) throw new Error("upsert не вернул строку");
  return toFlag(row);
}
