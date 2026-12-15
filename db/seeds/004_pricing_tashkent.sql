-- Тарифы, временные коэффициенты ETA и зоны доплат для Ташкента (UZS, минорная единица — тийин: 1 сум = 100 тийинов).

-- 1. Классы автомобилей
INSERT INTO pricing.vehicle_classes (code, title, seats, sort_order, is_active) VALUES
    ('econom',   'Эконом',     4, 1, true),
    ('comfort',  'Комфорт',    4, 2, true),
    ('business', 'Бизнес',     4, 3, true),
    ('xl',       'Минивэн XL', 6, 4, true)
ON CONFLICT (code) DO UPDATE SET
    title      = EXCLUDED.title,
    seats      = EXCLUDED.seats,
    sort_order = EXCLUDED.sort_order,
    is_active  = EXCLUDED.is_active;

-- 2. Базовые версии тарифов (version = 1) для зоны tas
-- Пример «Эконом»: посадка 5 000 сум (500 000 тийинов), 1 800 сум/км, 450 сум/мин, минимум 10 000 сум, шаг округления 500 сум.
INSERT INTO pricing.tariffs (
    id, service_area_id, vehicle_class, version, currency,
    base_fare_minor, per_km_minor, per_min_minor, min_fare_minor, rounding_step_minor,
    free_waiting_s, waiting_per_min_minor, cancel_fee_minor, valid_from, valid_to
) VALUES
    (
        '019ac000-0000-7000-8000-000000000401',
        '019ac000-0000-7000-8000-000000000002',
        'econom', 1, 'UZS',
        500000, 180000, 45000, 1000000, 50000,
        180, 60000, 700000, '2026-01-01T00:00:00Z', NULL
    ),
    (
        '019ac000-0000-7000-8000-000000000402',
        '019ac000-0000-7000-8000-000000000002',
        'comfort', 1, 'UZS',
        750000, 240000, 60000, 1500000, 50000,
        180, 80000, 1000000, '2026-01-01T00:00:00Z', NULL
    ),
    (
        '019ac000-0000-7000-8000-000000000403',
        '019ac000-0000-7000-8000-000000000002',
        'business', 1, 'UZS',
        1500000, 420000, 100000, 3000000, 100000,
        300, 150000, 2000000, '2026-01-01T00:00:00Z', NULL
    ),
    (
        '019ac000-0000-7000-8000-000000000404',
        '019ac000-0000-7000-8000-000000000002',
        'xl', 1, 'UZS',
        1100000, 300000, 75000, 2200000, 50000,
        240, 100000, 1400000, '2026-01-01T00:00:00Z', NULL
    )
ON CONFLICT (service_area_id, vehicle_class, version) DO UPDATE SET
    currency              = EXCLUDED.currency,
    base_fare_minor       = EXCLUDED.base_fare_minor,
    per_km_minor          = EXCLUDED.per_km_minor,
    per_min_minor         = EXCLUDED.per_min_minor,
    min_fare_minor        = EXCLUDED.min_fare_minor,
    rounding_step_minor   = EXCLUDED.rounding_step_minor,
    free_waiting_s        = EXCLUDED.free_waiting_s,
    waiting_per_min_minor = EXCLUDED.waiting_per_min_minor,
    cancel_fee_minor      = EXCLUDED.cancel_fee_minor;

-- 3. Коэффициенты времени в пути (в часовом поясе Asia/Tashkent)
-- days_mask: Пн–Пт = 31 (1+2+4+8+16), Сб–Вс = 96 (32+64), все дни = 127
INSERT INTO pricing.time_factors (id, service_area_id, days_mask, start_local, end_local, eta_factor, priority, label) VALUES
    (
        '019ac000-0000-7000-8000-000000000501',
        '019ac000-0000-7000-8000-000000000002',
        31, '07:30', '10:30', 1.35, 20, 'Утренний час пик'
    ),
    (
        '019ac000-0000-7000-8000-000000000502',
        '019ac000-0000-7000-8000-000000000002',
        31, '17:00', '20:00', 1.40, 20, 'Вечерний час пик'
    ),
    (
        '019ac000-0000-7000-8000-000000000503',
        '019ac000-0000-7000-8000-000000000002',
        96, '11:00', '19:00', 1.15, 10, 'Дневной трафик выходного дня'
    ),
    (
        '019ac000-0000-7000-8000-000000000504',
        '019ac000-0000-7000-8000-000000000002',
        127, '22:30', '06:00', 0.90, 15, 'Ночной свободный трафик'
    )
ON CONFLICT (id) DO UPDATE SET
    days_mask   = EXCLUDED.days_mask,
    start_local = EXCLUDED.start_local,
    end_local   = EXCLUDED.end_local,
    eta_factor  = EXCLUDED.eta_factor,
    priority    = EXCLUDED.priority,
    label       = EXCLUDED.label;

-- 4. Зоны фиксированных доплат: Международный аэропорт Ташкент (+5 000 сум) и вокзал Ташкент-Северный (+3 000 сум)
INSERT INTO pricing.zone_surcharges (id, service_area_id, name, zone, applies_to, amount_minor, is_active) VALUES
    (
        '019ac000-0000-7000-8000-000000000601',
        '019ac000-0000-7000-8000-000000000002',
        'Аэропорт Ташкент им. Ислама Каримова',
        ST_Multi(ST_ForcePolygonCCW(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON('{
            "type": "Polygon",
            "coordinates": [[
                [69.2630, 41.2490], [69.3050, 41.2490], [69.3050, 41.2695], [69.2630, 41.2695], [69.2630, 41.2490]
            ]]
        }'), 4326))))::geometry(MultiPolygon, 4326),
        'both',
        500000,
        true
    ),
    (
        '019ac000-0000-7000-8000-000000000602',
        '019ac000-0000-7000-8000-000000000002',
        'Вокзал Ташкент-Северный',
        ST_Multi(ST_ForcePolygonCCW(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON('{
            "type": "Polygon",
            "coordinates": [[
                [69.2820, 41.2870], [69.2930, 41.2870], [69.2930, 41.2940], [69.2820, 41.2940], [69.2820, 41.2870]
            ]]
        }'), 4326))))::geometry(MultiPolygon, 4326),
        'pickup',
        300000,
        true
    )
ON CONFLICT (id) DO UPDATE SET
    name         = EXCLUDED.name,
    zone         = EXCLUDED.zone,
    applies_to   = EXCLUDED.applies_to,
    amount_minor = EXCLUDED.amount_minor,
    is_active    = EXCLUDED.is_active;
