import type { TrialBalanceResponse } from "@taxi/contracts";
import type { Sql } from "../../platform/db";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";

export type AccountType = "asset" | "liability" | "revenue" | "expense";
export type LedgerEntryKind =
  | "ride_capture"
  | "ride_cash"
  | "tip"
  | "cancel_fee"
  | "refund"
  | "payout"
  | "debt_settlement"
  | "driver_topup"
  | "reversal";

export type PostingSpec = {
  accountCode: string;
  accountType: AccountType;
  ownerType: "driver" | "passenger" | "platform";
  ownerId: string | null;
  amountMinor: bigint; // + дебет, - кредит
  currency: string;
};

/**
 * Журнал двойной записи (double-entry bookkeeping, §10.1-B):
 * - сумма строк каждой проводки строго равна 0 (проверяется и в TS, и отложенным триггером PostgreSQL);
 * - строки неизменяемы (UPDATE/DELETE запрещены триггером);
 * - кэш остатков `ledger.account_balances` ведётся только для «холодных» счетов (водители, пассажиры),
 *   а «горячие» счета платформы (`platform_commission`, `psp_clearing`) не сериализуют транзакции.
 */
export class LedgerService {
  constructor(private readonly sql: Sql) {}

  async ensureAccount(
    q: Sql,
    input: {
      code: string;
      type: AccountType;
      ownerType: "driver" | "passenger" | "platform";
      ownerId: string | null;
      currency: string;
    },
  ): Promise<string> {
    const existing = await q<Array<{ id: string }>>`
      select id from ledger.accounts where code = ${input.code} limit 1
    `;
    if (existing[0]) return existing[0].id;

    const id = newId();
    const inserted = await q<Array<{ id: string }>>`
      insert into ledger.accounts (id, code, type, owner_type, owner_id, currency)
      values (${id}::uuid, ${input.code}, ${input.type}, ${input.ownerType}, ${input.ownerId ? input.ownerId : null}::uuid, ${input.currency})
      on conflict (code) do update set code = excluded.code
      returning id
    `;
    const row = inserted[0];
    if (!row) throw new Error(`Не удалось создать счёт ledger ${input.code}`);
    return row.id;
  }

  /**
   * Атомарная идемпотентная запись сбалансированной проводки.
   * Повтор с тем же `idempotencyKey` возвращает id существующей проводки без дубля.
   */
  async postEntry(input: {
    kind: LedgerEntryKind;
    idempotencyKey: string;
    orderId?: string | null;
    paymentId?: string | null;
    reversesEntryId?: string | null;
    description: string;
    createdBy?: string;
    now: Date;
    postings: PostingSpec[];
  }): Promise<{ entryId: string; created: boolean }> {
    const nonZero = input.postings.filter((p) => p.amountMinor !== 0n);
    if (nonZero.length < 2) {
      throw new DomainError("LEDGER_UNBALANCED", "Проводка должна содержать минимум 2 ненулевые строки", 500);
    }
    const sum = nonZero.reduce((acc, p) => acc + p.amountMinor, 0n);
    if (sum !== 0n) {
      throw new DomainError("LEDGER_UNBALANCED", `Несбалансированная проводка: сумма=${sum.toString()}`, 500);
    }

    return this.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;

      const existing = await q<Array<{ id: string }>>`
        select id from ledger.entries where idempotency_key = ${input.idempotencyKey} limit 1
      `;
      if (existing[0]) {
        return { entryId: existing[0].id, created: false };
      }

      const entryId = newId();
      const ins = await q<Array<{ id: string }>>`
        insert into ledger.entries (
          id, kind, idempotency_key, order_id, payment_id, reverses_entry_id, description, created_at, created_by
        )
        values (
          ${entryId}::uuid,
          ${input.kind},
          ${input.idempotencyKey},
          ${input.orderId ?? null}::uuid,
          ${input.paymentId ?? null}::uuid,
          ${input.reversesEntryId ?? null}::uuid,
          ${input.description},
          ${input.now},
          ${input.createdBy ?? "system"}
        )
        on conflict (idempotency_key) do nothing
        returning id
      `;

      if (!ins[0]) {
        const raced = await q<Array<{ id: string }>>`
          select id from ledger.entries where idempotency_key = ${input.idempotencyKey} limit 1
        `;
        return { entryId: raced[0]?.id ?? entryId, created: false };
      }

      for (const p of nonZero) {
        const accountId = await this.ensureAccount(q, {
          code: p.accountCode,
          type: p.accountType,
          ownerType: p.ownerType,
          ownerId: p.ownerId,
          currency: p.currency,
        });

        const [postingRow] = await q<Array<{ id: string }>>`
          insert into ledger.postings (entry_id, account_id, amount_minor, currency)
          values (${entryId}::uuid, ${accountId}::uuid, ${p.amountMinor.toString()}::bigint, ${p.currency})
          returning id::text as id
        `;

        // Кэш остатка обновляем ТОЛЬКО для холодных счетов (водители / пассажиры), чтобы не создавать горячую блокировку
        if (p.ownerType === "driver" || p.ownerType === "passenger") {
          const postingId = postingRow?.id ?? "0";
          await q`
            insert into ledger.account_balances (account_id, balance_minor, last_posting_id, updated_at)
            values (${accountId}::uuid, ${p.amountMinor.toString()}::bigint, ${postingId}::bigint, ${input.now})
            on conflict (account_id) do update set
              balance_minor = ledger.account_balances.balance_minor + excluded.balance_minor,
              last_posting_id = greatest(ledger.account_balances.last_posting_id, excluded.last_posting_id),
              updated_at = excluded.updated_at
          `;
        }
      }

      return { entryId, created: true };
    });
  }

  async getAccountBalanceMinor(accountCode: string): Promise<bigint> {
    const rows = await this.sql<Array<{ bal: string }>>`
      select coalesce(sum(p.amount_minor), 0)::text as bal
      from ledger.accounts a
      left join ledger.postings p on p.account_id = a.id
      where a.code = ${accountCode}
    `;
    return BigInt(rows[0]?.bal ?? "0");
  }

  async getTrialBalance(): Promise<TrialBalanceResponse> {
    const rows = await this.sql<Array<{ code: string; type: string; currency: string; bal: string }>>`
      select
        a.code,
        a.type,
        a.currency,
        coalesce(sum(p.amount_minor), 0)::text as bal
      from ledger.accounts a
      left join ledger.postings p on p.account_id = a.id
      group by a.id, a.code, a.type, a.currency
      order by a.code asc
    `;

    let total = 0n;
    const accounts = rows.map((r) => {
      const b = BigInt(r.bal);
      total += b;
      return {
        code: r.code,
        type: r.type,
        currency: r.currency.trim(),
        balanceMinor: Number(b),
      };
    });

    return {
      totalMinor: Number(total),
      balanced: total === 0n,
      accounts,
    };
  }
}
