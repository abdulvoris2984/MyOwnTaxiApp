// Собирает локальный поисковый индекс геокодера Photon по Узбекистану (Фаза 2):
//   1) собирает Docker-образ yandexclone-photon:1.3.0 (Java 21 + Photon 1.3.0 + встроенный OpenSearch);
//   2) скачивает еженедельный JSONL-дамп Центральной Азии с сервера GraphHopper (~199 МБ, с проверкой MD5);
//   3) импортирует в infra/data/photon/photon_data ТОЛЬКО Узбекистан (-country-codes uz) с языками ru,uz,en.
// Почему из JSONL-дампа, а не готовый tar.bz2: готового бинарного индекса отдельно для UZ нет,
// а кроме того готовые бинарные дампы не содержат русского языка (только en/de/fr + local).
// Запуск: npm run photon:build   (нужен запущенный Docker)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

const ROOT = resolve(import.meta.dirname, "..");
const DATA_DIR = join(ROOT, "infra", "data", "photon");
const DUMP_URL =
  process.env.PHOTON_DUMP_URL ??
  "https://download1.graphhopper.com/public/asia/central-asia/photon-dump-central-asia-1.0-latest.jsonl.zst";
const COUNTRIES = process.env.PHOTON_COUNTRY_CODES ?? "uz";
const LANGUAGES = process.env.PHOTON_LANGUAGES ?? "ru,uz,en";
const IMAGE = "yandexclone-photon:1.3.0";

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", cwd: ROOT, ...opts });

async function md5File(path) {
  const hash = createHash("md5");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function fetchRemoteMd5(url) {
  try {
    const res = await fetch(`${url}.md5`);
    if (!res.ok) return null;
    const text = (await res.text()).trim();
    return text.split(/\s+/)[0]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

async function ensureDump() {
  mkdirSync(DATA_DIR, { recursive: true });
  const fileName = basename(new URL(DUMP_URL).pathname);
  const target = join(DATA_DIR, fileName);
  const expectedMd5 = await fetchRemoteMd5(DUMP_URL);

  if (existsSync(target)) {
    if (!expectedMd5) {
      const mb = (statSync(target).size / 1e6).toFixed(1);
      console.log(`\n[2/3] Дамп уже скачан (${mb} МБ): infra/data/photon/${fileName}`);
      return fileName;
    }
    const actualMd5 = await md5File(target);
    if (actualMd5 === expectedMd5) {
      const mb = (statSync(target).size / 1e6).toFixed(1);
      console.log(`\n[2/3] Дамп уже скачан и прошёл проверку MD5 (${mb} МБ): infra/data/photon/${fileName}`);
      return fileName;
    }
    console.log("\n[2/3] Контрольная сумма локального дампа устарела — перекачиваю…");
  } else {
    console.log(`\n[2/3] Скачиваю дамп Photon: ${DUMP_URL}`);
  }

  run("curl.exe", ["-fL", "--retry", "3", "-o", target, DUMP_URL]);
  if (expectedMd5) {
    const actualMd5 = await md5File(target);
    if (actualMd5 !== expectedMd5) {
      throw new Error(`MD5 скачанного дампа не совпал: ожидался ${expectedMd5}, получен ${actualMd5}`);
    }
  }
  const mb = (statSync(target).size / 1e6).toFixed(1);
  console.log(`      готово: ${mb} МБ (MD5 ок)`);
  return fileName;
}

console.log("[1/3] Собираю Docker-образ геокодера Photon 1.3.0…");
run("docker", ["compose", "-f", "infra/docker-compose.yml", "--env-file", ".env", "build", "photon"]);
run("docker", ["compose", "-f", "infra/docker-compose.yml", "--env-file", ".env", "stop", "photon"]);

const dumpFile = await ensureDump();

console.log(`\n[3/3] Импортирую индекс Photon (страны: ${COUNTRIES}, языки: ${LANGUAGES})…`);
run("docker", [
  "run",
  "--rm",
  "--entrypoint",
  "/bin/sh",
  "-v",
  `${DATA_DIR}:/data`,
  IMAGE,
  "-ec",
  `zstd --stdout -d "/data/${dumpFile}" | java -Xmx2g -jar /photon/photon.jar import -import-file - -data-dir /data -country-codes "${COUNTRIES}" -languages "${LANGUAGES}"`,
]);

console.log("\nГотово: индекс лежит в infra/data/photon/photon_data");
console.log("Дальше: npm run infra:up (поднимет Photon на http://127.0.0.1:2322)");
