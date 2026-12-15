import { describe, expect, it } from "vitest";
import { lonLatToTile, MAX_MERCATOR_LAT, metersPerPixel, tileBounds, tileToLonLat } from "./tiles";

describe("lonLatToTile", () => {
  it("зум 0: весь мир — один тайл 0/0/0", () => {
    expect(lonLatToTile(69.28, 41.31, 0)).toEqual({ z: 0, x: 0, y: 0 });
    expect(lonLatToTile(-120, -40, 0)).toEqual({ z: 0, x: 0, y: 0 });
  });

  it("зум 1: четыре квадранта, y считается сверху вниз (схема XYZ)", () => {
    expect(lonLatToTile(-90, 45, 1)).toEqual({ z: 1, x: 0, y: 0 }); // северо-запад
    expect(lonLatToTile(90, 45, 1)).toEqual({ z: 1, x: 1, y: 0 }); // северо-восток
    expect(lonLatToTile(-90, -45, 1)).toEqual({ z: 1, x: 0, y: 1 }); // юго-запад
    expect(lonLatToTile(90, -45, 1)).toEqual({ z: 1, x: 1, y: 1 }); // юго-восток
  });

  it("края мира не выходят за сетку (lon 180, широты за пределом Меркатора)", () => {
    const z = 10;
    const n = 2 ** z;
    expect(lonLatToTile(180, 0, z).x).toBe(n - 1);
    expect(lonLatToTile(-180, 0, z).x).toBe(0);
    expect(lonLatToTile(0, 89.9, z).y).toBe(0);
    expect(lonLatToTile(0, -89.9, z).y).toBe(n - 1);
    expect(lonLatToTile(0, MAX_MERCATOR_LAT, 20).y).toBe(0);
  });

  it("Ташкентская телебашня на зуме 12 — тайл 2836/1530 (ручной расчёт по формуле: x≈2836.32, y≈1530.47)", () => {
    expect(lonLatToTile(69.2858, 41.3456, 12)).toEqual({ z: 12, x: 2836, y: 1530 });
  });
});

describe("tileToLonLat и tileBounds", () => {
  it("левый верхний угол мира — (−180, 85.05)", () => {
    const nw = tileToLonLat(0, 0, 0);
    expect(nw.lon).toBe(-180);
    expect(nw.lat).toBeCloseTo(MAX_MERCATOR_LAT, 6);
  });

  it("туда-обратно: точка внутри тайла снова попадает в этот тайл", () => {
    for (const z of [3, 10, 15, 20]) {
      for (const [lon, lat] of [
        [69.2797, 41.3111],
        [-73.9857, 40.7484],
        [151.2093, -33.8688],
      ] as const) {
        const tile = lonLatToTile(lon, lat, z);
        const [w, s, e, n] = tileBounds(tile);
        expect(lon).toBeGreaterThanOrEqual(w);
        expect(lon).toBeLessThan(e);
        expect(lat).toBeGreaterThanOrEqual(s);
        expect(lat).toBeLessThan(n);
        const center = lonLatToTile((w + e) / 2, (s + n) / 2, z);
        expect(center).toEqual(tile);
      }
    }
  });
});

describe("metersPerPixel", () => {
  it("экватор, зум 0, тайл 256 px — ~156 543 м/px (классическая таблица OSM)", () => {
    expect(metersPerPixel(0, 0, 256)).toBeCloseTo(156_543.03, 1);
  });

  it("в MapLibre (тайл 512 px) вдвое меньше при том же зуме", () => {
    expect(metersPerPixel(0, 0, 512)).toBeCloseTo(78_271.52, 1);
  });

  it("на широте Ташкента и зуме 15 — около 1.8 м/px, на экваторе было бы 2.4 (Меркатор растягивает к полюсам)", () => {
    const mpp = metersPerPixel(41.31, 15);
    expect(mpp).toBeGreaterThan(1.75);
    expect(mpp).toBeLessThan(1.85);
    expect(metersPerPixel(0, 15)).toBeCloseTo(2.39, 2);
  });
});
