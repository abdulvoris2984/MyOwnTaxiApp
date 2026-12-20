# ADR 0044: Распределённые блокировки Redis — эффективность против корректности

- **Статус:** Принято (Фаза 8)
- **Контекст:** В диспетчеризации одновременно работают несколько воркеров, таймауты офферов и отмены пассажиров.

## Решение
Разделяем две задачи (в духе анализа Мартина Клеппмана):
1. **Эффективность (Redis):**
   - Захват водителя — атомарный Lua CAS `online → offered` (`claimDriverForOfferLua`), убирающий водителя из `drv:geo:{area}:avail:{class}` и H3-ячейки.
   - Блокировка диспетчера заказа — `SET lock:dispatch:order:{orderId} <token> NX PX <ttl>`, снятие строго через Lua compare-and-delete (удаляется только свой токен).
   - **Fencing tokens:** монотонный счётчик `INCR fence:dispatch:{orderId}`; запись в `dispatch.dispatch_sessions` проходит только при `WHERE fence <= $fence`, отсекая «проснувшиеся» после GC-паузы старые воркеры.
2. **Корректность (PostgreSQL — единственный источник истины):**
   - Частичный уникальный индекс `offers_one_pending_per_driver_uidx` (`UNIQUE (driver_id) WHERE status = 'pending'`).
   - Частичный уникальный индекс `offers_one_accepted_per_order_uidx` (`UNIQUE (order_id) WHERE status = 'accepted'`).
   - Оптимистичная блокировка заказа (`WHERE version = $expected`) и `orders_one_active_driver_uidx` (Фаза 7).

## Альтернатива
Транзакционные `pg_advisory_xact_lock(hashtext(orderId))` гарантируют взаимное исключение внутри одной SQL-транзакции без TTL, но удерживают соединение пула на время сетевых вызовов OSRM; поэтому для оркестрации шагов оставлен Redis + fencing, а для инвариантов — ограничения PostgreSQL.
