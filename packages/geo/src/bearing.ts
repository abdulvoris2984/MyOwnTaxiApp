import type { GeoPoint } from "./distance";

/**
 * Начальный азимут (bearing) из точки A в точку B в градусах [0; 360) по часовой стрелке от севера:
 *   0° — строго на север, 90° — восток, 180° — юг, 270° — запад.
 * При совпадении точек возвращает 0.
 */
export function initialBearing(from: GeoPoint, to: GeoPoint): number {
  if (from.lat === to.lat && from.lon === to.lon) return 0;

  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const toDeg = (rad: number) => (rad * 180) / Math.PI;

  const phi1 = toRad(from.lat);
  const phi2 = toRad(to.lat);
  const dLambda = toRad(to.lon - from.lon);

  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const deg = toDeg(Math.atan2(y, x));
  return (deg + 360) % 360;
}
