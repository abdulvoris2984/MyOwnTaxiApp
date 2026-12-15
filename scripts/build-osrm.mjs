// Собирает дорожный граф OSRM (алгоритм MLD) по городу проекта (Фаза 3):
//   1) скачивает региональную выгрузку Geofabrik asia/uzbekistan-latest.osm.pbf (~127 МБ, с проверкой MD5);
//   2) вырезает прямоугольник зоны обслуживания с запасом (geo.service_areas.max_bounds) через osmium extract;
//   3) прогоняет конвейер OSRM MLD: osrm-extract (car.lua) → osrm-partition → osrm-customize в infra/data/osrm/<версия>/;
//   4) переключает infra/data/osrm/active-version.txt на новую сборку (поддержка blue/green обновлений без простоя).
// Запуск: npm run osrm:build   (нужны запущенные Docker и PostgreSQL с сидами)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import postgres from "postgres";

const ROOT = resolve(import.meta.dirname, "..");
const OSRM_DIR = join(ROOT, "infra", "data", "osrm");
const AREA = process.env.SERVICE_AREA ?? "tas";
const PBF_URL = process.env.OSRM_PBF_URL ?? "https://download.geofabrik.de/asia/uzbekistan-latest.osm.pbf";
const OSRM_IMAGE = "ghcr.io/project-osrm/osrm-backend:v6.0.0";
const OSMIUM_IMAGE = "yandexclone-osmium:24.04";
const VERSION = process.env.OSRM_GRAPH_VERSION ?? new Date().toISOString().slice(0, 10);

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

async function readBbox() {
  const sql = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    const [row] = await sql`
      select ST_XMin(max_bounds) as w, ST_YMin(max_bounds) as s, ST_XMax(max_bounds) as e, ST_YMax(max_bounds) as n
      from geo.service_areas where code = ${AREA}
    `;
    if (!row) throw new Error(`Зона ${AREA} не найдена — выполни npm run db:reset`);
    return [row.w, row.s, row.e, row.n].map((v) => Number(v).toFixed(4));
  } finally {
    await sql.end();
  }
}

function ensureOsmiumImage() {
  try {
    execFileSync("docker", ["image", "inspect", OSMIUM_IMAGE], { stdio: "ignore" });
  } catch {
    console.log("\n[1/4] Собираю вспомогательный образ osmium-tool (один раз)…");
    execFileSync("docker", ["build", "-t", OSMIUM_IMAGE, "-"], {
      input:
        "FROM ubuntu:24.04\nRUN apt-get update && apt-get install -y --no-install-recommends osmium-tool && rm -rf /var/lib/apt/lists/*\n",
      stdio: ["pipe", "inherit", "inherit"],
    });
  }
}

async function ensurePbf() {
  mkdirSync(OSRM_DIR, { recursive: true });
  const fileName = basename(new URL(PBF_URL).pathname);
  const target = join(OSRM_DIR, fileName);
  const expectedMd5 = await fetchRemoteMd5(PBF_URL);

  if (existsSync(target)) {
    if (!expectedMd5 || (await md5File(target)) === expectedMd5) {
      const mb = (statSync(target).size / 1e6).toFixed(1);
      console.log(`\n[2/4] Выгрузка OSM уже скачана (${mb} МБ): infra/data/osrm/${fileName}`);
      return fileName;
    }
    console.log("\n[2/4] Контрольная сумма локального .osm.pbf устарела — перекачиваю…");
  } else {
    console.log(`\n[2/4] Скачиваю выгрузку Geofabrik: ${PBF_URL}`);
  }

  run("curl.exe", ["-fL", "--retry", "3", "-o", target, PBF_URL]);
  if (expectedMd5) {
    const actual = await md5File(target);
    if (actual !== expectedMd5) {
      throw new Error(`MD5 скачанного PBF не совпал: ожидался ${expectedMd5}, получен ${actual}`);
    }
  }
  const mb = (statSync(target).size / 1e6).toFixed(1);
  console.log(`      готово: ${mb} МБ`);
  return fileName;
}

ensureOsmiumImage();
const bbox = await readBbox();
const pbfFile = await ensurePbf();

const versionDir = join(OSRM_DIR, VERSION);
mkdirSync(versionDir, { recursive: true });

console.log(`\n[3/4] Вырезаю город (${AREA}, bbox ${bbox.join(",")}) → infra/data/osrm/${VERSION}/city.osm.pbf`);
run("docker", [
  "run",
  "--rm",
  "-v",
  `${OSRM_DIR}:/data`,
  OSMIUM_IMAGE,
  "sh",
  "-ec",
  `osmium extract -b ${bbox.join(",")} --strategy=smart --overwrite "/data/${pbfFile}" -o "/data/${VERSION}/city.osm.pbf" && osmium fileinfo -e "/data/${VERSION}/city.osm.pbf"`,
]);

console.log(`\n[4/4] Строю дорожный граф OSRM (алгоритм MLD, профиль car.lua) → версия ${VERSION}`);
run("docker", [
  "run",
  "--rm",
  "-v",
  `${versionDir}:/data`,
  OSRM_IMAGE,
  "sh",
  "-ec",
  "osrm-extract -p /opt/car.lua /data/city.osm.pbf && osrm-partition /data/city.osrm && osrm-customize /data/city.osrm",
]);

writeFileSync(join(OSRM_DIR, "active-version.txt"), `${VERSION}\n`);
writeFileSync(
  join(versionDir, "graph-meta.json"),
  `${JSON.stringify({ version: VERSION, serviceArea: AREA, bbox: bbox.map(Number), builtAt: new Date().toISOString() }, null, 2)}\n`,
);

console.log(`\nГотово: граф OSRM версии ${VERSION} собран в infra/data/osrm/${VERSION}/`);
console.log("Дальше: npm run infra:up (поднимет OSRM на http://127.0.0.1:5000)");
