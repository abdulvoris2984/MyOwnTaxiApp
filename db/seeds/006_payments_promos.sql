-- Базовые счета платформы (UZS, в тийинах: 1 сум = 100 тийинов) и стартовые промокоды Ташкента.

INSERT INTO ledger.accounts (id, code, type, owner_type, owner_id, currency) VALUES
    ('019ac000-0000-7000-8000-000000009001', 'psp_clearing:UZS',        'asset',   'platform', NULL, 'UZS'),
    ('019ac000-0000-7000-8000-000000009002', 'platform_commission:UZS', 'revenue', 'platform', NULL, 'UZS'),
    ('019ac000-0000-7000-8000-000000009003', 'fee_revenue:UZS',         'revenue', 'platform', NULL, 'UZS'),
    ('019ac000-0000-7000-8000-000000009004', 'promo_expense:UZS',       'expense', 'platform', NULL, 'UZS'),
    ('019ac000-0000-7000-8000-000000009005', 'refund_expense:UZS',      'expense', 'platform', NULL, 'UZS')
ON CONFLICT (code) DO NOTHING;

INSERT INTO pricing.promo_codes (
    id, code, kind, value, max_discount_minor, min_fare_minor, valid_from, valid_to, max_uses_total, first_ride_only, is_active
) VALUES
    ('019ac000-0000-7000-8000-000000009101', 'TASHKENT20',  'percent', 2000,   1000000, 1000000, '2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', 1000, false, true),
    ('019ac000-0000-7000-8000-000000009102', 'WELCOME5000', 'fixed',   500000, NULL,    1000000, '2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', 500,  false, true)
ON CONFLICT (code) DO NOTHING;
