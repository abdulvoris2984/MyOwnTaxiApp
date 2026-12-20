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
| `nearest:v{graphVersion}:{lat5},{lon5}` | String (JSON привязки точки к дороге `/nearest`) | 86400 с (24 ч) | `modules/routing/routing.service.ts` | `POST /api/v1/routing/snap` | следующий запрос сходит в локальный OSRM (~5 мс); смена версии графа автоматически делает старые ключи нечитаемыми |
| `route:v{graphVersion}:car:{lat4,lon4}:{lat4,lon4}:{alts\|single}:{curb\|unrestricted}:{steps\|nosteps}` | String (JSON сырого ответа OSRM `/route` со всеми альтернативами) | 1800 с (30 мин) | `modules/routing/routing.service.ts` | `POST /api/v1/routing/route`, `POST /api/v1/pricing/quotes` (переключение альтернативы читает тот же ключ) | маршрут построится заново в OSRM; приблизительный (`approximate`) маршрут в кэш не пишется |
| `tariffs:{areaCode}:active:v1` | String (JSON тарифов, коэффициентов ETA и зон доплат; деньги — строки `bigint`) | 300 с | `modules/pricing/tariffs.repository.ts` (cache-aside) | `POST /api/v1/pricing/quotes`, `GET /api/v1/pricing/tariffs` | следующий расчёт прочитает PostgreSQL; при правке тарифов — `DEL` или подождать 5 мин. Симулятор `/dev/pricing/simulate` кэш не использует |
| `quote:{quoteId}` | Hash `{userId, quoteGroupId, priceMinor, currency, tariffId, vehicleClass, expiresAt, approximate}` | 300 с (срок жизни quote) | `modules/pricing/quotes.service.ts` | быстрая проверка quote при создании заказа (Фаза 7) | источник истины — `pricing.fare_quotes` в PostgreSQL; проверка пойдёт в базу |
| `rl:tb:quotes:{userId}` | Hash `{tokens, ts}` | 60 с | `platform/rate-limit/token-bucket.ts` | `POST /api/v1/pricing/quotes` | ведро пользователя сбрасывается до полной ёмкости (`10` жетонов, пополнение `2/с`) |
| `rl:fw:{scope}:{subject}:{epochSec}` | String (целый счётчик) | 2 с | `platform/rate-limit/fixed-window.ts` (учебный лимитер) | тесты сравнения алгоритмов rate limiting | счётчик текущей секунды начинается с нуля |
| `auth:otp:{otpRequestId}` | Hash `{phone, codeHash, attempts, createdAt}` | 300 с (срок кода) | `modules/identity/auth.service.ts` (`/auth/otp/request`) | `/auth/otp/verify` — Lua-скрипт атомарно проверяет существование и делает `HINCRBY attempts` | код пропал = истёк: пользователь запросит новый. Сам код не хранится — только HMAC с перцем |
| `auth:otp:cooldown:{phoneE164}` | String `"1"` | 60 с (`SET NX EX`) | там же | там же | можно запросить код раньше на минуту — безвредно |
| `auth:otp:daily:{phoneE164}:{yyyymmdd}` | String (счётчик) | 86400 с | там же (`INCR`, дата по Ташкенту) | там же — больше 10 → `OTP_DAILY_LIMIT` | суточный лимит номера начинается заново |
| `rl:tb:otp-ip:{ip}` | Hash `{tokens, ts}` | 3600 с | `platform/rate-limit/token-bucket.ts` | `/auth/otp/request` | ведро IP сбрасывается до ёмкости (20 запросов кода в час) |
| `rl:global:sms:{epochMinute}` | String (счётчик) | 120 с | `modules/identity/auth.service.ts` | там же — больше `SMS_GLOBAL_PER_MIN` (60) → `RATE_LIMITED` | бюджет SMS текущей минуты начинается с нуля |
| `auth:revoked-sid:{sessionId}` | String `"1"` | 960 с (срок access-токена + 60 с) | выход, «Выйти на всех», блокировка, повтор refresh-токена | проверка каждого access-токена (`denylist.ts`) | если Redis недоступен, проверка идёт в PostgreSQL `identity.sessions.revoked_at` — отозванная сессия не оживёт |
| `dev:sms:inbox` | List (JSON сообщений, последние 50) | 86400 с | `DevInboxSmsSender` (вместо настоящего SMS-шлюза) | `GET /api/v1/dev/sms-inbox`, подсказка кода на экране входа, Dev-панель | старые dev-SMS исчезают; в production отправителя нет |
| `lock:job:{jobName}` | String (UUIDv7-токен владельца) | 300 с (`SET NX PX`); по окончании снимается Lua compare-and-delete — только своим токеном | `platform/jobs/lease.ts` | экземпляры API, запускающие ежечасные задачи `driver-documents-expiry`, `auth-tokens-cleanup` | TTL сам освобождает аренду, если экземпляр упал посреди задачи |

Суффикс `v1` (или состав хэша параметров) фиксирует версию формата: поменяли структуру значения → новый суффикс, старый кэш истечёт сам.

Временные ключи для ручных проверок (`test:*`) живут не дольше нескольких секунд и в приложении не используются.
