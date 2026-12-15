-- Зона обслуживания «Ташкент» (упрощённый полигон города из 13 точек, [lon, lat]).
-- Хочешь другой город — нарисуй полигон на geojson.io и замени координаты, центр, часовой пояс и валюту,
-- затем пересобери свои тайлы: SERVICE_AREA=<код> в .env, npm run tiles:build && npm run tiles:styles.

-- Раньше учебной зоной была Москва — убираем её, если она осталась в базе
DELETE FROM geo.service_areas WHERE code = 'msk';

INSERT INTO geo.service_areas (id, code, name, timezone, currency, boundary, default_center, default_zoom, max_bounds)
SELECT
    '019ac000-0000-7000-8000-000000000002'::uuid,
    'tas', 'Ташкент', 'Asia/Tashkent', 'UZS',
    area.boundary,
    ST_SetSRID(ST_MakePoint(69.2797, 41.3111), 4326),   -- сквер Амира Темура
    11,
    ST_Envelope(ST_Expand(area.boundary, 0.25))          -- запас ~20–28 км вокруг зоны
FROM (
    SELECT ST_Multi(ST_ForcePolygonCCW(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON('{
        "type": "Polygon",
        "coordinates": [[
            [69.215, 41.385], [69.290, 41.392], [69.350, 41.372], [69.400, 41.340], [69.418, 41.300],
            [69.395, 41.258], [69.345, 41.225], [69.270, 41.200], [69.205, 41.212], [69.155, 41.245],
            [69.130, 41.290], [69.140, 41.335], [69.170, 41.368], [69.215, 41.385]
        ]]
    }'), 4326))))::geometry(MultiPolygon, 4326) AS boundary
) AS area
ON CONFLICT (code) DO UPDATE SET
    name           = EXCLUDED.name,
    timezone       = EXCLUDED.timezone,
    currency       = EXCLUDED.currency,
    boundary       = EXCLUDED.boundary,
    default_center = EXCLUDED.default_center,
    default_zoom   = EXCLUDED.default_zoom,
    max_bounds     = EXCLUDED.max_bounds,
    updated_at     = now();
