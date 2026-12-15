// Генерирует СВОИ стили карты (MapLibre Style Spec) поверх слоёв Protomaps:
// берём готовые «флейворы» light/dark и перекрашиваем их в палитру проекта (дизайн-токены).
// Результат: infra/tiles/styles/taxi-light.json и taxi-dark.json — их отдаёт nginx.
// Запуск: npm run tiles:styles
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { layers, namedFlavor } from "@protomaps/basemaps";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, "infra", "tiles", "styles");
const TILES = (process.env.TILES_BASE_URL ?? "http://localhost:8081").replace(/\/$/, "");
const AREA = process.env.SERVICE_AREA ?? "tas";

// Принципы стиля для такси: подложка приглушённая (не спорит с машинами и маршрутом),
// дороги читаемые, магистрали — фирменным жёлтым, точек интереса минимум.
const palettes = {
  light: {
    base: "light",
    sprite: "light",
    colors: {
      background: "#f4f4f1",
      earth: "#f1f0ec",
      water: "#bcd5e8",
      park_a: "#dbe8cd",
      park_b: "#d3e4c3",
      wood_a: "#d7e5c8",
      wood_b: "#cfe0bf",
      buildings: "#e4e2db",
      highway: "#ffd84d",
      highway_casing_early: "#e3b400",
      highway_casing_late: "#e3b400",
      major: "#ffffff",
      major_casing_early: "#d9d8d2",
      major_casing_late: "#d9d8d2",
      minor_a: "#ffffff",
      minor_b: "#ffffff",
      roads_label_major: "#3a3a40",
      roads_label_minor: "#6b6b73",
      city_label: "#17171a",
      subplace_label: "#6b6b73",
    },
  },
  dark: {
    base: "dark",
    sprite: "dark",
    colors: {
      background: "#101013",
      earth: "#16161a",
      water: "#0f2436",
      park_a: "#17251a",
      park_b: "#152218",
      wood_a: "#16231a",
      wood_b: "#142017",
      buildings: "#22222a",
      highway: "#c9a227",
      highway_casing_early: "#8a6d10",
      highway_casing_late: "#8a6d10",
      major: "#34343d",
      major_casing_early: "#26262d",
      major_casing_late: "#26262d",
      minor_a: "#2a2a31",
      minor_b: "#2a2a31",
      roads_label_major: "#d4d4dc",
      roads_label_minor: "#9a9aa5",
      city_label: "#f1f1f3",
      subplace_label: "#9a9aa5",
    },
  },
};

function buildStyle(name, { base, sprite, colors }) {
  const flavor = { ...namedFlavor(base), ...colors };
  const styleLayers = layers("protomaps", flavor, { lang: "ru" }).map((layer) =>
    // точки интереса (кафе, магазины…) — только на самых крупных масштабах, чтобы не шумели
    layer.id === "pois" ? { ...layer, minzoom: Math.max(layer.minzoom ?? 0, 16) } : layer,
  );
  return {
    version: 8,
    name,
    glyphs: `${TILES}/fonts/{fontstack}/{range}.pbf`,
    sprite: `${TILES}/sprites/v4/${sprite}`,
    sources: {
      protomaps: {
        type: "vector",
        url: `pmtiles://${TILES}/tiles/${AREA}.pmtiles`,
        attribution:
          '<a href="https://protomaps.com">Protomaps</a> © <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
      },
    },
    layers: styleLayers,
  };
}

mkdirSync(OUT, { recursive: true });
for (const [key, palette] of Object.entries(palettes)) {
  const style = buildStyle(`YandexClone ${key}`, palette);
  const file = join(OUT, `taxi-${key}.json`);
  writeFileSync(file, `${JSON.stringify(style, null, 2)}\n`);
  console.log(`style: ${file} — ${style.layers.length} слоёв`);
}
