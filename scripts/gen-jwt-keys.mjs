// Генерирует новую пару ключей подписи JWT (Ed25519) для API (Фаза 4, ADR 0020).
//   infra/secrets/jwt/<kid>.pem — приватный ключ PKCS#8 (папка вне git).
// kid — дата + буква: 2026-12-15-a, 2026-12-15-b … Строки сортируются как даты, поэтому API по умолчанию
// подписывает самым новым ключом, а все остальные ключи в папке остаются в JWKS для проверки старых токенов.
//
// Ротация: npm run jwt:keys → перезапустить API (новые токены подписаны новым kid, старые ещё валидны)
//          → через 15+ минут удалить старый <kid>.pem → перезапустить API.
// Запуск: npm run jwt:keys
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const dir = resolve(ROOT, process.env.JWT_KEYS_DIR ?? "infra/secrets/jwt");
mkdirSync(dir, { recursive: true });

const today = new Date().toISOString().slice(0, 10);
const taken = new Set(readdirSync(dir).filter((f) => f.endsWith(".pem")));
let kid = "";
for (const letter of "abcdefghijklmnopqrstuvwxyz") {
  if (!taken.has(`${today}-${letter}.pem`)) {
    kid = `${today}-${letter}`;
    break;
  }
}
if (!kid) throw new Error("Слишком много ключей за один день");

const { privateKey } = generateKeyPairSync("ed25519");
const file = join(dir, `${kid}.pem`);
if (existsSync(file)) throw new Error(`Файл уже существует: ${file}`);
// mode 0o600 — читать может только владелец (на Windows права задаёт NTFS, но флаг безвреден)
writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });

const all = readdirSync(dir)
  .filter((f) => f.endsWith(".pem"))
  .sort();
console.log(`Новый ключ подписи JWT: kid=${kid}`);
console.log(`  файл: ${file}`);
console.log(`Ключи в папке (все попадут в JWKS): ${all.map((f) => f.replace(/\.pem$/, "")).join(", ")}`);
console.log("Перезапусти API, чтобы новые токены подписывались этим ключом.");
