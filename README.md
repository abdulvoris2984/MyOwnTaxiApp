# YandexClone — учебный агрегатор такси

Свой клон Uber / Яндекс Go, который пишется с нуля, чтобы разобраться во всём под капотом:
векторные карты, геокодинг, маршрутизация, реалтайм, диспетчеризация, гонки данных, деньги.
Бюджет — 0 ₽: только open source. Полный план — [docs/master-plan.md](docs/master-plan.md).

**Статус:** ✅ **Все 16 фаз (0–15) завершены!** Полный полностековый агрегатор такси (Ташкент, `UZS` в тийинах): векторные карты + Photon + OSRM, аутентификация OTP/Ed25519/RBAC, Socket.IO реалтайм + трекинг GPS/Калман, заказы с `Idempotency-Key` и Transactional Outbox, диспетчеризация v1/v2 (Lua CAS + Венгерский алгоритм $O(n^2 m)$ + отдельный `dispatch-worker`), живая поездка (PIN, reroute, чат, шеринг), неизменяемый двойной `ledger` (`SUM = 0`) + Mock PSP HMAC, динамический Surge (HyperLogLog + EWMA + гистерезис), детерминированная DES-симуляция + `SimClock` + открытая модель нагрузки, Prometheus `/metrics` + W3C `traceparent` + CSP + антифрод `WITH RECURSIVE` + приватность, устанавливаемая PWA (Service Worker, Wake Lock, Web Push, code-splitting) и production Docker/Caddy/CI инфраструктура.

**Город:** Ташкент (код зоны `tas`, `Asia/Tashkent`, валюта `UZS`) — см. [ADR 0008](docs/adr/0008-city-tashkent.md). Примеры в мастер-плане написаны на московских координатах — подставляй ташкентские.

## Что нужно установить

- Node.js 24 LTS (npm идёт в комплекте)
- Docker Desktop
- Git

## Запуск

```bash
cp .env.example .env      # настройки; поменяй POSTGRES_PASSWORD и тот же пароль в DATABASE_URL
npm install               # библиотеки для всех частей проекта
npm run photon:build      # один раз: собрать поисковый индекс Photon по Узбекистану (ru/uz/en)
npm run infra:up          # PostgreSQL + PostGIS, Redis, RedisInsight, nginx с тайлами, Photon и OSRM в Docker
npm run jwt:keys          # один раз: ключ подписи токенов Ed25519 в infra/secrets/jwt/ (не в git)
npm run db:reset          # создать базу, применить миграции, залить тестовые данные (зона, тарифы, пользователи)
npm run osrm:build        # один раз (нужна база с зоной): дорожный граф OSRM по Ташкенту, ~5 мин
npm run infra:up          # ещё раз — чтобы поднялся OSRM с готовым графом
npm run dev               # API на :3000 и сайт на :5173
```

Свои тайлы карты (по желанию — по умолчанию карта берётся с OpenFreeMap):

```bash
npm run tiles:build       # вырезать город из сборки Protomaps (Ташкент ~20 МБ) + шрифты и иконки
npm run tiles:styles      # собрать свои стили taxi-light / taxi-dark
npm run infra:up          # поднимет и nginx с тайлами на :8081
```

Переключить карту на свои тайлы — фича-флаг `tiles.mode` в лаунчере (или `PUT /api/v1/dev/flags/tiles.mode` с `{"enabled": true, "payload": {"mode": "pmtiles"}}`).

Открыть:

| Что | Адрес |
|---|---|
| Лаунчер (сайт) | http://localhost:5173 |
| Пассажир | http://passenger.localhost:5173/passenger |
| Водитель / второй водитель | http://driver.localhost:5173/driver · http://driver2.localhost:5173/driver |
| Админ (очередь водителей) | http://admin.localhost:5173/admin |
| Симулятор / Dev-панель (вход, токены, SMS) | http://localhost:5173/sim · /dev |
| API: живость | http://127.0.0.1:3000/health/live |
| API: готовность | http://127.0.0.1:3000/health/ready |
| Документация API (Swagger) | http://localhost:5173/docs (через прокси Vite) или http://127.0.0.1:3000/docs |
| Геокодер Photon (статус) | http://127.0.0.1:2322/status |
| Роутер OSRM (проверка) | http://127.0.0.1:5000/nearest/v1/driving/69.2797,41.3111 |
| RedisInsight | http://localhost:5540 |
| Свои тайлы и стили (nginx) | http://localhost:8081/styles/taxi-light.json |

Каждая роль живёт на своём хосте: cookie привязаны к хосту, поэтому в одном браузере одновременно работают сессии пассажира, двух водителей и админа (ADR 0021). Chrome и Firefox открывают `*.localhost` без настройки. Войти можно по номеру +998 (код придёт во «Входящие SMS» — подсказка прямо на экране входа) или кнопкой быстрого входа под тестовым пользователем.

## Структура

```
apps/
  api/            сервер: Fastify + TypeScript (модульный монолит: health, meta, dev, identity, geo, routing, pricing)
  web/            сайт: React + Vite + MapLibre (лаунчер, пассажир с маршрутом и тарифами, водитель, симулятор, dev-панель)
packages/
  contracts/      Zod-схемы запросов/ответов — общие для сервера и сайта
  geo/            чистые гео-функции: тайлы Web Mercator, гаверсинус, H3, ray casting полигона, polyline6, азимут
  tsconfig/       общие настройки TypeScript
db/
  migrations/     SQL-миграции (dbmate)
  seeds/          тестовые данные (флаги, зона Ташкента, пользователи с телефонами +998, тарифы в UZS, водители)
infra/            docker-compose, tiles/ (nginx + стили), photon/ (Dockerfile геокодера), osrm/ (запуск роутера); данные в infra/data/ — не в git
scripts/          сборка тайлов, стилей, индекса Photon, графа OSRM, ключей JWT и заливка сидов
docs/             план, ADR 0001–0024, реестры ключей Redis и кодов ошибок
```

## Команды

| Команда | Что делает |
|---|---|
| `npm run dev` | API и сайт вместе, с перезапуском при изменениях |
| `npm run dev:sim` | симулятор ботов-водителей по маршрутам OSRM (`http://127.0.0.1:3100`) |
| `npm run dev:multi` | кластер из двух API (`api-1:3001`, `api-2:3002`) + сайт через балансировщик nginx (`:3080`) |
| `npm run ws:raw` / `ws:bench` | учебный RFC 6455 WS-сервер (`:3999`) / мини-нагрузка 500 WS-соединений |
| `npm run check` | проверка типов + линтер + все тесты |
| `npm test` | тесты (нужна запущенная инфраструктура) |
| `npm run lint` / `npm run format` | проверить / исправить стиль кода (Biome) |
| `npm run infra:up` / `infra:down` / `infra:ps` / `infra:logs` | управление контейнерами |
| `npm run db:migrate` / `db:rollback` / `db:status` | миграции базы |
| `npm run db:new -- имя` | новая миграция |
| `npm run db:seed` / `db:reset` | тестовые данные / пересоздать базу с нуля |
| `npm run jwt:keys` | новый ключ подписи access-токенов (Ed25519) в `infra/secrets/jwt/`; подписывает самый новый, старые остаются в JWKS для проверки |
| `npm run tiles:build` / `tiles:styles` | свои тайлы карты / свои стили карты |
| `npm run photon:build` | скачать дамп и собрать индекс геокодера Photon по Узбекистану |
| `npm run osrm:build` | скачать OSM Узбекистана, вырезать Ташкент и собрать новую версию дорожного графа OSRM (MLD) |

## Документация

- [Мастер-план](docs/master-plan.md) — все 16 фаз
- [Архитектурные решения (ADR 0001–0072)](docs/adr/)
- [Операционные ранбуки](docs/runbooks.md)
- [Инвентаризация PII](docs/privacy/pii-inventory.md)
- [Масштабирование ×10 и ×100](docs/scaling.md)
- [Ретроспектива проекта](docs/retrospective.md)
- [Ключи Redis](docs/redis-keys.md)
- [Коды ошибок API](docs/error-codes.md)
