-- Стартовые фича-флаги (идемпотентно: повторный запуск ничего не ломает).
INSERT INTO ops.feature_flags (key, enabled, payload, description) VALUES
    ('tiles.mode',           true,  '{"mode": "openfreemap"}', 'Источник тайлов карты: openfreemap или свои pmtiles (Фаза 1)'),
    ('geo.primary_provider', true,  '{"provider": "photon"}', 'Основной провайдер геокодинга: photon или nominatim (Фаза 2)'),
    ('dispatch.algorithm',   true,  '{"strategy": "sequential"}', 'Стратегия диспетчеризации: sequential или batch (Фазы 8 и 12)'),
    ('surge.enabled',        false, '{}', 'Динамическое ценообразование (Фаза 11)'),
    ('auth.refresh_grace',   true,  '{}', 'Окно терпимости 10 с при повторе refresh-токена (гонка вкладок). Выключите, чтобы увидеть REFRESH_REUSED (Фаза 4)')
ON CONFLICT (key) DO NOTHING;
