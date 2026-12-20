# ADR 0054: Сквозная нумерация чеков без дыр и гонкоустойчивые промокоды

- **Статус:** Принято (Фаза 10)
- **Контекст:** Стандартные `SEQUENCE` PostgreSQL не откатываются при rollback и оставляют дыры в нумерации чеков, а наивная проверка `if (used < max)` для промокодов пробивается параллельными запросами.

## Решение
1. **Чеки (`payments.receipts`):** таблица-счётчик `payments.receipt_counters (year PK, last_seq)` инкрементируется `UPDATE ... RETURNING last_seq` внутри той же транзакции, что и `INSERT` чека (`YYYY-000001`). При откате транзакции номер не теряется. (Реальная фискализация ОФД/54-ФЗ/ГНК — вне учебного проекта.)
2. **Промокоды (`pricing.promo_codes`):** атомарный условный `UPDATE ... SET used_count = used_count + 1 WHERE used_count < max_uses_total` + `CHECK (used_count <= max_uses_total)` + частичный уникальный индекс `(promo_id, user_id) WHERE status IN ('reserved','used')`. При гонке на последнем использовании побеждает ровно один пассажир.
