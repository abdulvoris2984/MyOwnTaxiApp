-- Зона обслуживания: бизнес-полигон «где мы работаем» (не обязательно административная граница).

-- migrate:up
CREATE TABLE geo.service_areas (
    id             uuid        PRIMARY KEY,
    code           text        NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_]+$'),   -- tas
    name           text        NOT NULL,                                        -- Ташкент
    timezone       text        NOT NULL,                                        -- Asia/Tashkent: ночные тарифы и час пик (Фаза 3)
    currency       char(3)     NOT NULL,                                        -- UZS
    -- MultiPolygon: город может состоять из несвязных кусков; невалидную геометрию база не примет
    boundary       geometry(MultiPolygon, 4326) NOT NULL CHECK (ST_IsValid(boundary)),
    default_center geometry(Point, 4326)        NOT NULL,                       -- стартовая камера
    default_zoom   real        NOT NULL DEFAULT 11,
    max_bounds     geometry(Polygon, 4326),                                     -- дальше этого прямоугольника камеру не пускаем
    is_active      boolean     NOT NULL DEFAULT true,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

-- GiST — пространственный индекс (R-дерево по ограничивающим прямоугольникам) для «точка внутри полигона»
CREATE INDEX service_areas_boundary_gix ON geo.service_areas USING gist (boundary);

-- migrate:down
DROP TABLE IF EXISTS geo.service_areas;
