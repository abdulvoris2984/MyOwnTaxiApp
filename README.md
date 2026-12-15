# YandexClone — учебный агрегатор такси

Свой клон Uber / Яндекс Go, который пишется с нуля, чтобы разобраться во всём под капотом:
векторные карты, геокодинг, маршрутизация, реалтайм, диспетчеризация, гонки данных, деньги.
Бюджет — 0 ₽: только open source. Полный план — [docs/master-plan.md](docs/master-plan.md).

**Статус:** Фаза 3 готова — свой роутер OSRM 6.0 (MLD) по Ташкенту с версиями графа, привязка точек к дороге, маршрут с альтернативами на карте, матрица `/table`, версионированные тарифы в сумах с коэффициентами часа пик, предварительная цена (quote на 5 минут) с детализацией и приблизительный режим при отказе OSRM. Дальше — Фаза 4 (идентичность, роли, профили водителей, сессии вкладок).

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
npm run db:reset          # создать базу, применить миграции, залить тестовые данные (зона, тарифы)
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
| Пассажир / водитель / симулятор / Dev-панель | http://localhost:5173/passenger · /driver · /sim · /dev |
| API: живость | http://127.0.0.1:3000/health/live |
| API: готовность | http://127.0.0.1:3000/health/ready |
| Документация API (Swagger) | http://127.0.0.1:3000/docs |
| Геокодер Photon (статус) | http://127.0.0.1:2322/status |
| Роутер OSRM (проверка) | http://127.0.0.1:5000/nearest/v1/driving/69.2797,41.3111 |
| RedisInsight | http://localhost:5540 |
| Свои тайлы и стили (nginx) | http://localhost:8081/styles/taxi-light.json |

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
  seeds/          тестовые данные (флаги, зона Ташкента, dev-пользователи, тарифы в UZS)
infra/            docker-compose, tiles/ (nginx + стили), photon/ (Dockerfile геокодера), osrm/ (запуск роутера); данные в infra/data/ — не в git
scripts/          сборка тайлов, стилей, индекса Photon, графа OSRM и заливка сидов
docs/             план, ADR 0001–0018, реестры ключей Redis и кодов ошибок
```

## Команды

| Команда | Что делает |
|---|---|
| `npm run dev` | API и сайт вместе, с перезапуском при изменениях |
| `npm run check` | проверка типов + линтер + все тесты |
| `npm test` | тесты (нужна запущенная инфраструктура) |
| `npm run lint` / `npm run format` | проверить / исправить стиль кода (Biome) |
| `npm run infra:up` / `infra:down` / `infra:ps` / `infra:logs` | управление контейнерами |
| `npm run db:migrate` / `db:rollback` / `db:status` | миграции базы |
| `npm run db:new -- имя` | новая миграция |
| `npm run db:seed` / `db:reset` | тестовые данные / пересоздать базу с нуля |
| `npm run tiles:build` / `tiles:styles` | свои тайлы карты / свои стили карты |
| `npm run photon:build` | скачать дамп и собрать индекс геокодера Photon по Узбекистану |
| `npm run osrm:build` | скачать OSM Узбекистана, вырезать Ташкент и собрать новую версию дорожного графа OSRM (MLD) |

## Документация

- [Мастер-план](docs/master-plan.md) — все 16 фаз
- [Архитектурные решения (ADR)](docs/adr/)
- [Ключи Redis](docs/redis-keys.md)
- [Коды ошибок API](docs/error-codes.md)
