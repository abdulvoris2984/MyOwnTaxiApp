# YandexClone — учебный агрегатор такси

Свой клон Uber / Яндекс Go, который пишется с нуля, чтобы разобраться во всём под капотом:
векторные карты, геокодинг, маршрутизация, реалтайм, диспетчеризация, гонки данных, деньги.
Бюджет — 0 ₽: только open source. Полный план — [docs/master-plan.md](docs/master-plan.md).

**Статус:** Фаза 1 готова — векторная карта города в своём стиле, зона обслуживания, геолокация. Дальше — Фаза 2 (геокодинг).

**Город:** Ташкент (код зоны `tas`, `Asia/Tashkent`, валюта `UZS`) — см. [ADR 0008](docs/adr/0008-city-tashkent.md). Примеры в мастер-плане написаны на московских координатах — подставляй ташкентские.

## Что нужно установить

- Node.js 24 LTS (npm идёт в комплекте)
- Docker Desktop
- Git

## Запуск за 5 команд

```bash
cp .env.example .env      # настройки; поменяй POSTGRES_PASSWORD и тот же пароль в DATABASE_URL
npm install               # библиотеки для всех частей проекта
npm run infra:up          # PostgreSQL + PostGIS, Redis, RedisInsight в Docker
npm run db:reset          # создать базу, применить миграции, залить тестовые данные
npm run dev               # API на :3000 и сайт на :5173
```

Свои тайлы карты (по желанию — по умолчанию карта берётся с OpenFreeMap):

```bash
npm run tiles:build       # вырезать город из сборки Protomaps (Ташкент ~21 МБ) + шрифты и иконки
npm run tiles:styles      # собрать свои стили taxi-light / taxi-dark
npm run infra:up          # поднимет и nginx с тайлами на :8081
```

Переключить карту на свои тайлы — фича-флаг `tiles.mode` в лаунчере (или `PUT /api/v1/dev/flags/tiles.mode` с `{"enabled": true, "payload": {"mode": "pmtiles"}}`).

Открыть:

| Что | Адрес |
|---|---|
| Лаунчер (сайт) | http://localhost:5173 |
| API: живость | http://127.0.0.1:3000/health/live |
| API: готовность | http://127.0.0.1:3000/health/ready |
| Документация API (Swagger) | http://127.0.0.1:3000/docs |
| RedisInsight | http://localhost:5540 |
| Пассажир / водитель / симулятор | http://localhost:5173/passenger · /driver · /sim |
| Свои тайлы и стили (nginx) | http://localhost:8081/styles/taxi-light.json |

## Структура

```
apps/
  api/            сервер: Fastify + TypeScript (модульный монолит)
  web/            сайт: React + Vite + MapLibre (лаунчер, карта пассажира, водителя, симулятора)
packages/
  contracts/      Zod-схемы запросов/ответов — общие для сервера и сайта
  geo/            чистые гео-функции: номер тайла, метры на пиксель
  tsconfig/       общие настройки TypeScript
db/
  migrations/     SQL-миграции (dbmate)
  seeds/          тестовые данные
infra/            docker-compose, tiles/ (nginx, стили; скачанные тайлы и шрифты — не в git)
scripts/          служебные скрипты
docs/             план, ADR, реестры ключей Redis и кодов ошибок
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

## Документация

- [Мастер-план](docs/master-plan.md) — все 16 фаз
- [Архитектурные решения (ADR)](docs/adr/)
- [Ключи Redis](docs/redis-keys.md)
- [Коды ошибок API](docs/error-codes.md)
