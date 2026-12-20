import { existsSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";

/**
 * Тесты работают с той же базой, что и dev-приложение. Файлы чистят своих пользователей сами,
 * но geo/pricing-тесты входят под ЗАСЕВНЫМИ пользователями (bearerFor) — без уборки их «Мои устройства»
 * и журнал безопасности обрастали бы десятками тестовых сессий.
 *
 * Признак тестовой сессии — User-Agent "lightMyRequest": его ставит app.inject() (запрос без сети),
 * настоящий браузер такого не пришлёт. Чистим до прогона (хвосты прошлых) и после.
 */
async function purgeTestSessions(): Promise<void> {
  const rootEnv = resolve(import.meta.dirname, "../../../../.env");
  if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);
  const url = process.env.DATABASE_URL;
  if (!url) return;
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => {
      await tx`
        delete from identity.auth_events
        where meta->>'sessionId' in (select id::text from identity.sessions where user_agent = 'lightMyRequest')`;
      // refresh_tokens удалятся каскадом (ON DELETE CASCADE)
      await tx`delete from identity.sessions where user_agent = 'lightMyRequest'`;
    });
  } finally {
    await sql.end();
  }
}

export async function setup(): Promise<void> {
  await purgeTestSessions();
}

export async function teardown(): Promise<void> {
  await purgeTestSessions();
}
