# ADR 0052: Двойная бухгалтерия (Ledger), триггеры PostgreSQL и холодный кэш остатков

- **Статус:** Принято (Фаза 10)
- **Контекст:** Хранение денег простым полем `balance = balance + X` теряет аудит, ломается при повторных вебхуках и допускает «возникновение денег из воздуха».

## Решение
1. Введена схема `ledger` (`accounts`, `entries`, `postings`) со знаковой конвенцией (дебет `+`, кредит `−`).
2. **Физические гарантии БД:**
   - `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` откатывает транзакцию при коммите, если у проводки `< 2` строк или `SUM(amount_minor) <> 0` (`LEDGER_UNBALANCED`);
   - `BEFORE UPDATE OR DELETE` триггер запрещает изменение/удаление строк (`LEDGER_IMMUTABLE`); исправления — только сторнирующей проводкой.
   - `UNIQUE (idempotency_key)` на `ledger.entries` делает каждую проводку строго однократной.
3. **Горячие против холодных счетов:** кэш остатков `ledger.account_balances` обновляется ТОЛЬКО для «холодных» счетов (`driver_balance:*`, `passenger_debt:*`), чтобы глобальные счета (`platform_commission:UZS`, `psp_clearing:UZS`) не создавали узкое место блокировок.
4. **Округление комиссии:** `commission = floor(amount × rate_bp / 10000)`, `driver = amount − commission` (лишний тийин детерминированно уходит водителю).
