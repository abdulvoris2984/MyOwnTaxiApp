import {
  cellToBoundary,
  cellToChildren,
  cellToLatLng,
  cellToParent,
  gridDisk,
  latLngToCell,
  polygonToCells,
} from "h3-js";
import type { GeoPoint } from "./distance";

/**
 * Разрешение H3 для квантования точки смещения (location bias) в автодополнении:
 * r7 ≈ 5,16 км², длина ребра ≈ 1,41 км — пользователи одного района делят общий кэш подсказок.
 */
export const H3_AUTOCOMPLETE_BIAS_RES = 7;

/** Разрешение H3 для подписок видимой области пассажира (r8 ≈ 0,74 км², ребро ≈ 530 м). */
export const H3_VIEWPORT_RES = 8;

/** Разрешение H3 для ячеек свободных водителей и предложения (r9 ≈ 0,1 км², ребро ≈ 200 м). */
export const H3_DRIVER_CELL_RES = 9;

/**
 * Разрешение H3 для кэша обратного геокодинга под пином:
 * r12 ≈ 307 м², длина ребра ≈ 10,9 м — мелкие сдвиги пина у одного подъезда попадают в кэш.
 */
export const H3_REVERSE_PIN_RES = 12;

/**
 * ВНИМАНИЕ (ADR 0003): h3-js принимает (lat, lng) — в обратном порядке относительно GeoJSON [lon, lat]!
 * Эта обёртка принимает наш стандартный объект { lat, lon }, чтобы порядок нигде не перепутали.
 */
export function pointToH3Cell(point: GeoPoint, resolution: number): string {
  return latLngToCell(point.lat, point.lon, resolution);
}

export function h3CellCenter(cell: string): GeoPoint {
  const [lat, lon] = cellToLatLng(cell);
  return { lat, lon };
}

export function h3ParentCell(cell: string, parentRes: number): string {
  return cellToParent(cell, parentRes);
}

export function h3ChildrenCells(cell: string, childRes: number): string[] {
  return cellToChildren(cell, childRes);
}

export function h3GridDisk(cell: string, k: number): string[] {
  return gridDisk(cell, k);
}

/** Граница гексагона в формате GeoJSON-кольца `[lon, lat][]` (замкнутая). */
export function h3CellToPolygonRing(cell: string): [number, number][] {
  const ring = cellToBoundary(cell, true) as [number, number][];
  if (ring.length > 0) {
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first && last && (first[0] !== last[0] || first[1] !== last[1])) {
      ring.push([first[0], first[1]]);
    }
  }
  return ring;
}

/**
 * Преобразование прямоугольника видимой области [minLon, minLat, maxLon, maxLat] в набор ячеек H3
 * с обязательным расширением кольцом gridDisk(1) по краям, чтобы машины у границы экрана не пропадали.
 */
export function bboxToH3CellsWithHalo(
  bbox: [number, number, number, number],
  resolution: number,
  maxCells = 30,
): string[] {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const poly: [number, number][] = [
    [minLon, minLat],
    [maxLon, minLat],
    [maxLon, maxLat],
    [minLon, maxLat],
    [minLon, minLat],
  ];

  const base = polygonToCells(poly, resolution, true);
  const centerCell = latLngToCell((minLat + maxLat) / 2, (minLon + maxLon) / 2, resolution);
  const seeds = base.length > 0 ? base : [centerCell];

  const withHalo = new Set<string>(seeds);
  for (const c of seeds) {
    for (const neighbor of gridDisk(c, 1)) {
      withHalo.add(neighbor);
      if (withHalo.size >= maxCells) return [...withHalo];
    }
  }
  return [...withHalo].slice(0, maxCells);
}
