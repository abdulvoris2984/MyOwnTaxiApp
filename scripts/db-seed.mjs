// Заливает тестовые данные: выполняет по порядку все файлы db/seeds/*.sql.
// Запуск: npm run db:seed  (строку подключения берёт из DATABASE_URL в .env)
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL не задан. Скопируй .env.example в .env.");
  process.exit(1);
}

const seedsDir = join(import.meta.dirname, "..", "db", "seeds");
const files = (await readdir(seedsDir)).filter((f) => f.endsWith(".sql")).sort();

const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  for (const file of files) {
    await sql.file(join(seedsDir, file));
    console.log(`seed: ${file} — ok`);
  }
} catch (err) {
  console.error("seed failed:", err.message);
  process.exitCode = 1;
} finally {
  await sql.end();
}
