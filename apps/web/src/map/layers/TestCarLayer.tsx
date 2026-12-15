import { useEffect, useMemo, useState } from "react";
import { useMap } from "../MapContext";
import { type LayerDef, useGeoJsonLayer } from "../useGeoJsonLayer";

/** Машинка вид сверху, носом на север (0°). Белая — цвет задаёт стиль (SDF-иконка перекрашивается через icon-color). */
const CAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">
  <rect x="14" y="4" width="20" height="40" rx="8" fill="#fff"/>
  <rect x="17" y="12" width="14" height="8" rx="2" fill="#000" fill-opacity="0.35"/>
  <rect x="17" y="30" width="14" height="6" rx="2" fill="#000" fill-opacity="0.25"/>
</svg>`;

const CAR_LAYERS: LayerDef[] = [
  {
    id: "test-car",
    type: "symbol",
    layout: {
      "icon-image": "car",
      "icon-size": 0.9,
      // поворот по направлению движения; "map" — машинка поворачивается вместе с картой, а не с экраном
      "icon-rotate": ["get", "bearing"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
    paint: { "icon-color": ["get", "color"], "icon-halo-color": "#000000", "icon-halo-width": 1 },
  },
];

/**
 * Тестовые машинки для проверки иконок и поворота (заготовка Фазы 6).
 * Картинку приходится добавлять заново после каждой смены стиля — setStyle удаляет и её.
 */
export function TestCarLayer({ center }: { center: { lat: number; lon: number } }) {
  const { map, styleVersion } = useMap();
  const [imageReady, setImageReady] = useState(0);

  useEffect(() => {
    if (!map || styleVersion === 0) return;
    let cancelled = false;
    const img = new Image(48, 48);
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(CAR_SVG)}`;
    img
      .decode()
      .then(() => {
        if (cancelled || map.hasImage("car")) return;
        map.addImage("car", img, { sdf: true, pixelRatio: 2 });
        setImageReady((n) => n + 1);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [map, styleVersion]);

  const cars = useMemo<GeoJSON.FeatureCollection>(() => {
    const items: [number, string, number, number][] = [
      [0, "#2f7cf6", 0, 0],
      [45, "#e08a00", 0.004, 0.004],
      [90, "#1f9d55", 0.008, 0],
      [200, "#7c4ddb", 0.004, -0.004],
    ];
    return {
      type: "FeatureCollection",
      features: items.map(([bearing, color, dLon, dLat]) => ({
        type: "Feature",
        properties: { bearing, color },
        geometry: { type: "Point", coordinates: [center.lon + dLon, center.lat + dLat] },
      })),
    };
  }, [center]);

  useGeoJsonLayer("test-cars", imageReady ? cars : null, CAR_LAYERS);
  return null;
}
