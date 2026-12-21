# ADR 0060: Цепочки заказов (order chaining) через expand-contract миграцию индекса

**Статус:** Принято (Фаза 12)

## Контекст

На Фазе 7 был создан частичный уникальный индекс `orders_one_active_driver_uidx` на `(driver_id)` для всех незавершённых заказов. Он гарантировал не более 1 активного заказа у водителя, но физически запрещал выдать водителю следующий заказ за 2–3 минуты до высадки текущего пассажира (order chaining).

## Решение

Выполнить безопасную миграцию схемы (`20261221000013_batch_dispatch_tables.sql`) по паттерну expand-contract:
1. Добавить колонку `orders.orders.driver_queue_position smallint NOT NULL DEFAULT 0 CHECK (driver_queue_position IN (0, 1))`: `0` — текущая поездка, `1` — следующий (chained) заказ в очереди.
2. Создать новый частичный уникальный индекс `orders_one_active_driver_pos_uidx ON orders.orders (driver_id, driver_queue_position) WHERE driver_id IS NOT NULL AND status IN (...)`.
3. Удалить старый индекс `orders_one_active_driver_uidx` только после создания нового (при `down`-откате индекс восстанавливается обратно).
4. В `dispatch.offers` добавлены поля `batch_id`, `is_chained` и `chain_eta_s` для аудита цепочечных назначений.

## Последствия

- Инвариант БД сохраняется на уровне ядра PostgreSQL: у водителя по-прежнему не может быть двух параллельных «текущих» (`pos = 0`) или двух «следующих» (`pos = 1`) заказов.
- Обратная совместимость со всеми существующими запросами сохранена за счёт `DEFAULT 0`.
