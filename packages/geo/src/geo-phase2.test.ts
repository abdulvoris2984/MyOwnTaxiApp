import { describe, expect, it } from "vitest";
import {
  distanceMeters,
  H3_AUTOCOMPLETE_BIAS_RES,
  H3_REVERSE_PIN_RES,
  h3CellCenter,
  isPointInMultiPolygon,
  pointToH3Cell,
} from "./index";

const AMIR_TEMUR = { lat: 41.3111, lon: 69.2797 };
const CHORSU = { lat: 41.3266, lon: 69.2367 };

describe("distanceMeters (формула гаверсинусов)", () => {
  it("сквер Амира Темура → базар Чорсу ≈ 3991 м (сходится с PostGIS ::geography из ADR 0003)", () => {
    const d = distanceMeters(AMIR_TEMUR, CHORSU);
    expect(d).toBeGreaterThanOrEqual(3975);
    expect(d).toBeLessThanOrEqual(4005);
  });

  it("симметрична и даёт 0 для совпадающих точек", () => {
    expect(distanceMeters(AMIR_TEMUR, AMIR_TEMUR)).toBe(0);
    expect(distanceMeters(AMIR_TEMUR, CHORSU)).toBe(distanceMeters(CHORSU, AMIR_TEMUR));
  });

  it("точно различает малые сдвиги пина (~11 м vs ~55 м)", () => {
    const near = { lat: AMIR_TEMUR.lat + 0.0001, lon: AMIR_TEMUR.lon }; // ~11 м на север
    const fifty = { lat: AMIR_TEMUR.lat + 0.0005, lon: AMIR_TEMUR.lon }; // ~56 м на север
    expect(distanceMeters(AMIR_TEMUR, near)).toBeGreaterThanOrEqual(10);
    expect(distanceMeters(AMIR_TEMUR, near)).toBeLessThanOrEqual(13);
    expect(distanceMeters(AMIR_TEMUR, fifty)).toBeGreaterThanOrEqual(54);
    expect(distanceMeters(AMIR_TEMUR, fifty)).toBeLessThanOrEqual(58);
  });
});

describe("H3 квантование координат", () => {
  it("центр ячейки r12 лежит в нескольких метрах от исходной точки (не перепутаны lat и lon)", () => {
    const cell = pointToH3Cell(AMIR_TEMUR, H3_REVERSE_PIN_RES);
    const center = h3CellCenter(cell);
    expect(distanceMeters(AMIR_TEMUR, center)).toBeLessThan(15);
  });

  it("сдвиг на ~2 м у центра ячейки r12 остаётся в той же ячейке, а на 60 м — уходит в другую", () => {
    const baseCell = pointToH3Cell(AMIR_TEMUR, H3_REVERSE_PIN_RES);
    const center = h3CellCenter(baseCell);
    const tinyShift = { lat: center.lat + 0.000015, lon: center.lon + 0.000015 };
    const farShift = { lat: center.lat + 0.0006, lon: center.lon };
    expect(pointToH3Cell(tinyShift, H3_REVERSE_PIN_RES)).toBe(baseCell);
    expect(pointToH3Cell(farShift, H3_REVERSE_PIN_RES)).not.toBe(baseCell);
  });

  it("ячейка r7 объединяет соседние кварталы (~300 м), но разделяет разные концы города", () => {
    const baseCell = pointToH3Cell(AMIR_TEMUR, H3_AUTOCOMPLETE_BIAS_RES);
    const center = h3CellCenter(baseCell);
    const sameNeighborhood = { lat: center.lat + 0.002, lon: center.lon + 0.002 };
    expect(pointToH3Cell(sameNeighborhood, H3_AUTOCOMPLETE_BIAS_RES)).toBe(baseCell);
    expect(pointToH3Cell(CHORSU, H3_AUTOCOMPLETE_BIAS_RES)).not.toBe(baseCell);
  });
});

describe("isPointInMultiPolygon (ray casting)", () => {
  const squareWithHole: [number, number][][][] = [
    [
      [
        [69.1, 41.2],
        [69.4, 41.2],
        [69.4, 41.4],
        [69.1, 41.4],
        [69.1, 41.2],
      ],
      [
        [69.24, 41.29],
        [69.26, 41.29],
        [69.26, 41.31],
        [69.24, 41.31],
        [69.24, 41.29],
      ],
    ],
  ];

  it("внутри внешнего кольца, снаружи квадрата и внутри дырки", () => {
    expect(isPointInMultiPolygon(AMIR_TEMUR, squareWithHole)).toBe(true);
    expect(isPointInMultiPolygon({ lat: 39.6542, lon: 66.9597 }, squareWithHole)).toBe(false);
    expect(isPointInMultiPolygon({ lat: 41.3, lon: 69.25 }, squareWithHole)).toBe(false); // в дырке
  });
});
