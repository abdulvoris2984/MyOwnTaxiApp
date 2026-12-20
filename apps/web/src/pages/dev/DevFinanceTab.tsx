import { useFinanceInvariants, useTrialBalance } from "../../api/payments";
import { formatMoneyMinor } from "../../lib/money";

export function DevFinanceTab() {
  const trial = useTrialBalance(true);
  const inv = useFinanceInvariants();

  const tb = trial.data;

  return (
    <div className="list" style={{ marginTop: "var(--space-3)" }}>
      <div className="grid">
        <div className="card list">
          <div className="card__head">Оборотно-сальдовая ведомость (Double-Entry Ledger)</div>
          {tb ? (
            <>
              <div className="row">
                <span>Итоговая сумма всех счетов (должна быть 0):</span>
                <strong className={`pill-badge mono ${tb.balanced ? "pill-badge--ok" : "pill-badge--danger"}`}>
                  {tb.totalMinor} тийинов {tb.balanced ? "✅" : "⚠"}
                </strong>
              </div>
              <div className="list" style={{ maxHeight: 280, overflowY: "auto", gap: 4 }}>
                {tb.accounts.map((a) => (
                  <div key={a.code} className="inspector-item">
                    <span className="mono">
                      {a.code} <span className="muted">({a.type})</span>
                    </span>
                    <span className="mono">{formatMoneyMinor(a.balanceMinor, a.currency, { signed: true })}</span>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="muted">Загружаю оборотку… (нужна роль admin для /admin/ledger/trial-balance)</div>
          )}
        </div>

        <div className="card list">
          <div className="card__head">Финансовые инварианты (Фаза 10)</div>
          <div className="muted">
            Проверяет баланс всех счетов (= 0), баланс каждой проводки, наличие чеков и консистентность промокодов.
          </div>
          <button type="button" className="btn btn--accent" disabled={inv.isPending} onClick={() => inv.mutate()}>
            {inv.isPending ? "Проверяю…" : "Проверить финансовые инварианты"}
          </button>
          {inv.data && (
            <div className={`alert ${inv.data.ok ? "" : "alert--danger"}`}>
              <strong>{inv.data.ok ? "✅ Все финансовые инварианты соблюдены" : "⚠ Нарушения:"}</strong>
              <div className="mono">trialBalanceMinor = {inv.data.trialBalanceMinor}</div>
              {inv.data.violations.map((v) => (
                <div key={v} className="mono">
                  • {v}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
