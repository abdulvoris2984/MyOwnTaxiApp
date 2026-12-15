// Собирает СВОИ тайлы карты, чтобы карта работала без внешних серверов:
//   1) вырезает город из ежедневной планетарной сборки Protomaps (PMTiles) — качаются только нужные байты (HTTP Range);
//   2) скачивает шрифты-глифы (SDF) и иконки (спрайты) из репозитория protomaps/basemaps-assets.
// Прямоугольник берётся из geo.service_areas.max_bounds — тот же, что ограничивает камеру.
// Запуск: npm run tiles:build   (нужны Docker, git и запущенная база)
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import postgres from "postgres";

const ROOT = resolve(import.meta.dirname, "..");
const TILES_DIR = join(ROOT, "infra", "tiles");
const AREA = process.env.SERVICE_AREA ?? "tas";
const MAX_ZOOM = Number(process.env.TILES_MAX_ZOOM ?? 14); // дальше MapLibre «доувеличивает» (overzoom)
const PMTILES_IMAGE = "ghcr.io/protomaps/go-pmtiles:latest";
const ASSETS_REPO = "https://github.com/protomaps/basemaps-assets.git";
const FONTS = ["Noto Sans Regular", "Noto Sans Medium", "Noto Sans Italic"];

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });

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

/** Ежедневные сборки называются YYYYMMDD.pmtiles и хранятся ограниченное время — ищем свежую. */
async function findBuild() {
  for (let daysAgo = 1; daysAgo <= 10; daysAgo++) {
    const d = new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
    const url = `https://build.protomaps.com/${d}.pmtiles`;
    const res = await fetch(url, { method: "HEAD" });
    if (res.ok) return url;
  }
  throw new Error("Не нашёл свежую сборку Protomaps за последние 10 дней");
}

async function extractPmtiles() {
  const out = join(TILES_DIR, "tiles");
  mkdirSync(out, { recursive: true });
  const bbox = await readBbox();
  const build = await findBuild();
  console.log(
    `\n[1/2] PMTiles: ${build}\n      bbox ${bbox.join(",")} · zoom ≤ ${MAX_ZOOM} → infra/tiles/tiles/${AREA}.pmtiles`,
  );
  run("docker", [
    "run",
    "--rm",
    "-v",
    `${out}:/data`,
    PMTILES_IMAGE,
    "extract",
    build,
    `/data/${AREA}.pmtiles`,
    `--bbox=${bbox.join(",")}`,
    `--maxzoom=${MAX_ZOOM}`,
  ]);
  const mb = (statSync(join(out, `${AREA}.pmtiles`)).size / 1e6).toFixed(1);
  console.log(`      готово: ${mb} МБ`);
}

function downloadAssets() {
  const fontsDir = join(TILES_DIR, "fonts");
  const spritesDir = join(TILES_DIR, "sprites", "v4");
  if (FONTS.every((f) => existsSync(join(fontsDir, f))) && existsSync(join(spritesDir, "light.json"))) {
    console.log("\n[2/2] Шрифты и спрайты уже скачаны — пропускаю");
    return;
  }
  console.log("\n[2/2] Шрифты (SDF-глифы) и спрайты из protomaps/basemaps-assets");
  const tmp = join(TILES_DIR, ".assets-tmp");
  rmSync(tmp, { recursive: true, force: true });
  // sparse checkout: скачиваем только нужные папки, а не весь репозиторий
  run("git", ["clone", "--depth", "1", "--filter=blob:none", "--sparse", "--quiet", ASSETS_REPO, tmp]);
  run("git", ["sparse-checkout", "set", ...FONTS.map((f) => `fonts/${f}`), "sprites/v4"], { cwd: tmp });
  for (const f of FONTS) cpSync(join(tmp, "fonts", f), join(fontsDir, f), { recursive: true });
  cpSync(join(tmp, "sprites", "v4"), spritesDir, { recursive: true });
  rmSync(tmp, { recursive: true, force: true });
  console.log("      готово: infra/tiles/fonts, infra/tiles/sprites/v4");
}

await extractPmtiles();
downloadAssets();
console.log("\nДальше: npm run tiles:styles (свои стили) и npm run infra:up (nginx на :8081)");
