# Реестр ключей Redis

Каждый ключ, который пишет приложение, описан здесь: тип, время жизни, кто пишет, кто читает и что будет, если ключ пропадёт.
Формат имени: `домен:сущность[:id][:поле]`.

| Ключ | Тип | TTL | Пишет | Читает | Если пропадёт |
|---|---|---|---|---|---|
| `ops:instance:{instanceId}` | Hash `{instanceId, version, pid, startedAt, lastBeatAt}` | 30 с, продлевается каждые 10 с | каждый инстанс API (`platform/heartbeat.ts`) | `GET /api/v1/dev/instances`, лаунчер | инстанс перестаёт быть виден в списке до следующего heartbeat (≤ 10 с); на работу не влияет |
| `geo:service_areas:v1` | String (JSON FeatureCollection) | 3600 с | `modules/geo/service-areas.service.ts` (cache-aside при промахе) | `GET /api/v1/geo/service-areas`, шлюз геокодинга | следующий запрос прочитает PostgreSQL и положит заново; при изменении зон — удалить вручную (`DEL`) |
| `geo:service_areas:etag:v1` | String (`"<16 hex>"`) | 3600 с | там же, вместе с JSON | там же — ответ `304 Not Modified` при совпадении `If-None-Match` | пересчитается вместе с JSON |
| `geo:ac:{sha1(provider\|normQuery\|lang\|biasCellR7\|limit)}` | String (JSON списка обезличенных кандидатов) | 86400 с (24 ч); пустой ответ — 3600 с (1 ч, negative caching) | `modules/geo/geocoding.service.ts` | `GET /api/v1/geo/autocomplete` | следующий запрос сходит в локальный Photon и наполнит кэш заново |
| `geo:rev:{h3CellR12}:{lang}` | String (JSON кандидата обратного геокодинга) | 604800 с (7 дней); пустой ответ — 3600 с | `modules/geo/geocoding.service.ts` | `GET /api/v1/geo/reverse` | следующий сдвиг пина сходит в Photon и наполнит кэш заново |
| `geo:item:{provider}:{providerRef}` | String (JSON снимка кандидата) | 86400 с (24 ч) | `modules/geo/geocoding.service.ts` при autocomplete/reverse | `POST /api/v1/geo/places/resolve` (когда передан только `id`) | клиент передаёт снимок `{ title, location }`, либо сервер делает lookup — потери данных нет |
| `geo:sf:{cacheKey}` | String (UUIDv7-токен инстанса) | 3000 мс (`SET NX PX 3000`) | `platform/resilience/single-flight.ts` | соседние инстансы API при одновременном промахе кэша | в худшем случае два инстанса параллельно спросят Photon по одному разу |
| `rl:tb:geo-ac:{userId}` | Hash `{tokens, ts}` | 60 с (обновляется Lua-скриптом) | `platform/rate-limit/token-bucket.ts` | `GET /api/v1/geo/autocomplete` | ведро пользователя сбрасывается до полной ёмкости (`10` жетонов) |
| `rl:tb:geo-rev:{userId}` | Hash `{tokens, ts}` | 60 с | там же | `GET /api/v1/geo/reverse` | ведро пользователя сбрасывается до полной ёмкости (`5` жетонов) |
| `rl:tb:upstream:{provider}` | Hash `{tokens, ts}` | 60 с | там же | исходящие вызовы к `photon` / `nominatim` | глобальное ведро провайдера пополняется до ёмкости |
| `rl:fw:{scope}:{subject}:{epochSec}` | String (целый счётчик) | 2 с | `platform/rate-limit/fixed-window.ts` (учебный лимитер) | тесты сравнения алгоритмов rate limiting | счётчик текущей секунды начинается с нуля |

Суффикс `v1` (или состав хэша параметров) фиксирует версию формата: поменяли структуру значения → новый суффикс, старый кэш истечёт сам.

Временные ключи для ручных проверок (`test:*`) живут не дольше нескольких секунд и в приложении не используются.
