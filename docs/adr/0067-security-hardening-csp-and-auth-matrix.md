# ADR 0067: Модель угроз STRIDE, OWASP API Top 10, строгий CSP и автоматическая матрица авторизации

**Статус:** Принято (Фаза 14)

## Контекст

По мере роста числа эндпоинтов возрастает риск случайного пропуска проверки прав (BFLA/BOLA), утечки dev-маршрутов в production или отсутствия защитных HTTP-заголовков.

## Решение

1. Заголовки безопасности в `apps/api/src/app.ts`: `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Permissions-Policy: geolocation=(self), camera=(), microphone=()`, HSTS в production и MapLibre-совместимый `Content-Security-Policy` (`worker-src 'self' blob:`, `frame-ancestors 'none'`).
2. Интеграционный тест `security.test.ts` проверяет матрицу авторизации для админ-маршрутов (`401` без токена, `403` для пассажира) и подтверждает, что при `appEnv="production"` маршруты `/api/v1/dev/*` не регистрируются (`404`).
3. Все критические решения администраторов фиксируются в `ops.admin_audit`, защищённой триггером `BEFORE UPDATE OR DELETE` (append-only).

## Последствия

- Регрессии в правах доступа или утечка `/dev/*` в production ловятся автоматически на этапе `npm run check`.
