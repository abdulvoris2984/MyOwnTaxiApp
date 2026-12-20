-- Профили водителей и автомобили для сидированных водителей (…201–205), чтобы в Фазах 6–8 было кого
-- выводить на линию без ручного онбординга. Все пятеро уже одобрены администратором (…301).
-- Госномера Ташкента (код региона 01) в формате частного автомобиля «01 A 123 BC».
-- Новых водителей заводи через онбординг на http://driver.localhost:5173 — так проверяется весь путь.

INSERT INTO identity.driver_profiles (
    user_id, status, first_name, last_name, license_number_last4, license_expires_at,
    reviewed_by, reviewed_at, version, created_at, updated_at
) VALUES
    ('019ac000-0000-7000-8000-000000000201', 'approved', 'Рустам',  'Алиев',    '4821', '2030-05-01',
     '019ac000-0000-7000-8000-000000000301', '2026-12-01T09:00:00Z', 3, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z'),
    ('019ac000-0000-7000-8000-000000000202', 'approved', 'Шерзод',  'Усманов',  '1177', '2029-09-15',
     '019ac000-0000-7000-8000-000000000301', '2026-12-01T09:00:00Z', 3, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z'),
    ('019ac000-0000-7000-8000-000000000203', 'approved', 'Бахтиёр', 'Мирзаев',  '9034', '2031-02-20',
     '019ac000-0000-7000-8000-000000000301', '2026-12-01T09:00:00Z', 3, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z'),
    ('019ac000-0000-7000-8000-000000000204', 'approved', 'Жасур',   'Холматов', '5560', '2028-11-30',
     '019ac000-0000-7000-8000-000000000301', '2026-12-01T09:00:00Z', 3, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z'),
    ('019ac000-0000-7000-8000-000000000205', 'approved', 'Фарход',  'Назаров',  '3302', '2030-07-07',
     '019ac000-0000-7000-8000-000000000301', '2026-12-01T09:00:00Z', 3, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z')
ON CONFLICT (user_id) DO UPDATE SET
    status             = EXCLUDED.status,
    first_name         = EXCLUDED.first_name,
    last_name          = EXCLUDED.last_name,
    license_expires_at = EXCLUDED.license_expires_at,
    reject_reason      = NULL;

INSERT INTO identity.vehicles (
    id, driver_id, make, model, color, year, plate_normalized, plate_display, seats, vehicle_class,
    status, is_current, created_at, updated_at
) VALUES
    ('019ac000-0000-7000-8000-000000000701', '019ac000-0000-7000-8000-000000000201', 'Chevrolet', 'Cobalt',  'белый',  2021,
     '01A123BC', '01 A 123 BC', 4, 'econom',   'active', true, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z'),
    ('019ac000-0000-7000-8000-000000000702', '019ac000-0000-7000-8000-000000000202', 'Chevrolet', 'Gentra',  'серый',  2022,
     '01B456KA', '01 B 456 KA', 4, 'econom',   'active', true, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z'),
    ('019ac000-0000-7000-8000-000000000703', '019ac000-0000-7000-8000-000000000203', 'Chevrolet', 'Malibu',  'чёрный', 2023,
     '01777MAX', '01 777 MAX', 4, 'comfort',  'active', true, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z'),
    ('019ac000-0000-7000-8000-000000000704', '019ac000-0000-7000-8000-000000000204', 'Kia',       'K5',      'синий',  2024,
     '01Q808QA', '01 Q 808 QA', 4, 'business', 'active', true, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z'),
    ('019ac000-0000-7000-8000-000000000705', '019ac000-0000-7000-8000-000000000205', 'Kia',       'Carnival','белый',  2022,
     '10X505XX', '10 X 505 XX', 7, 'xl',       'active', true, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')
ON CONFLICT (id) DO UPDATE SET
    make             = EXCLUDED.make,
    model            = EXCLUDED.model,
    color            = EXCLUDED.color,
    year             = EXCLUDED.year,
    plate_normalized = EXCLUDED.plate_normalized,
    plate_display    = EXCLUDED.plate_display,
    seats            = EXCLUDED.seats,
    vehicle_class    = EXCLUDED.vehicle_class,
    status           = EXCLUDED.status,
    is_current       = EXCLUDED.is_current;
