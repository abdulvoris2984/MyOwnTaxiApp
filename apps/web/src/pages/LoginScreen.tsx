import type { OtpRequestResponse } from "@taxi/contracts";
import { type ClipboardEvent, type FormEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { isApiError } from "../api/errors";
import { useDevUsers } from "../api/hooks";
import { devLoginAs, requestOtp, useSmsInbox, useUpdateMe, verifyOtp } from "../api/identity";
import { RoleLayout } from "../components/RoleLayout";
import { HOME_BY_ROLE, hostRole } from "../lib/hosts";
import { useAuthStore } from "../stores/auth";

const CODE_LENGTH = 6;

/** Ввод номера: храним 9 цифр национального номера, показываем «+998 90 123 45 67». */
function nationalDigits(input: string): string {
  let digits = input.replace(/\D/g, "");
  if (digits.startsWith("998") && digits.length > 9) digits = digits.slice(3);
  return digits.slice(0, 9);
}

function formatUz(national: string): string {
  const parts = [national.slice(0, 2), national.slice(2, 5), national.slice(5, 7), national.slice(7, 9)].filter(
    Boolean,
  );
  return `+998 ${parts.join(" ")}`.trimEnd();
}

const SESSION_MESSAGES: Record<string, string> = {
  SESSION_REVOKED: "Сессия завершена (выход на другом устройстве или блокировка). Войдите снова.",
  REFRESH_REUSED: "Обнаружено повторное использование refresh-токена — сессия отозвана в целях безопасности.",
  REFRESH_INVALID: "Сессия истекла. Войдите снова.",
};

function useCountdown(until: string | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [until]);
  return until ? Math.max(0, Math.ceil((new Date(until).getTime() - now) / 1000)) : 0;
}

function CodeCells({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled: boolean }) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  // Фокус в первую ячейку при показе шага (вместо autoFocus — явное действие после перехода)
  useEffect(() => {
    refs.current[0]?.focus();
  }, []);
  const cells = Array.from({ length: CODE_LENGTH }, (_, i) => value[i] ?? "");

  const setAt = (i: number, digit: string) => {
    const next = (value.slice(0, i) + digit + value.slice(i + 1)).replace(/\D/g, "").slice(0, CODE_LENGTH);
    onChange(next);
  };

  const onKeyDown = (i: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !cells[i] && i > 0) {
      setAt(i - 1, "");
      refs.current[i - 1]?.focus();
      e.preventDefault();
    }
    if (e.key === "ArrowLeft" && i > 0) refs.current[i - 1]?.focus();
    if (e.key === "ArrowRight" && i < CODE_LENGTH - 1) refs.current[i + 1]?.focus();
  };

  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const digits = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, CODE_LENGTH);
    if (digits) {
      e.preventDefault();
      onChange(digits);
      refs.current[Math.min(digits.length, CODE_LENGTH - 1)]?.focus();
    }
  };

  return (
    <fieldset className="otp-cells" disabled={disabled}>
      <legend className="visually-hidden">Код из SMS</legend>
      {cells.map((digit, i) => (
        <input
          // biome-ignore lint/suspicious/noArrayIndexKey: ячейки кода — фиксированные позиции
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          className="otp-cell"
          inputMode="numeric"
          // Браузер (и iOS/Android) предложит код из пришедшей SMS
          autoComplete={i === 0 ? "one-time-code" : "off"}
          aria-label={`Цифра ${i + 1} из ${CODE_LENGTH}`}
          maxLength={i === 0 ? CODE_LENGTH : 1}
          value={digit}
          onPaste={onPaste}
          onKeyDown={(e) => onKeyDown(i, e)}
          onChange={(e) => {
            const raw = e.target.value.replace(/\D/g, "");
            if (raw.length > 1) {
              // автоподстановка one-time-code кладёт весь код в первую ячейку
              onChange(raw.slice(0, CODE_LENGTH));
              refs.current[Math.min(raw.length, CODE_LENGTH - 1)]?.focus();
              return;
            }
            setAt(i, raw);
            if (raw && i < CODE_LENGTH - 1) refs.current[i + 1]?.focus();
          }}
        />
      ))}
    </fieldset>
  );
}

/** После входа LoginScreen сам уйдёт на домашний экран роли (эффект на user). */
function QuickLogin() {
  const users = useDevUsers();
  const role = hostRole();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useMemo(() => {
    const items = users.data?.items ?? [];
    return role ? [...items].sort((a, b) => Number(b.roles.includes(role)) - Number(a.roles.includes(role))) : items;
  }, [users.data, role]);

  if (!import.meta.env.DEV || list.length === 0) return null;
  return (
    <div className="card list">
      <div className="card__head">Dev: быстрый вход без SMS</div>
      <div className="muted">
        Полноценная сессия через POST /dev/auth/login-as (каждый вход — событие dev_login в журнале)
      </div>
      <div className="quick-login">
        {list.map((u) => (
          <button
            key={u.id}
            type="button"
            className={`btn ${role && u.roles.includes(role) ? "btn--accent" : ""}`}
            disabled={busy !== null}
            onClick={async () => {
              setBusy(u.id);
              setError(null);
              try {
                await devLoginAs(u.id);
              } catch (err) {
                setError(err instanceof Error ? err.message : "Не удалось войти");
              } finally {
                setBusy(null);
              }
            }}
          >
            {u.displayName ?? u.phoneMasked}
            <span className="muted"> · {u.roles.filter((r) => r !== "passenger").join(", ") || "passenger"}</span>
          </button>
        ))}
      </div>
      {error && <div className="form-error">{error}</div>}
    </div>
  );
}

export function LoginScreen() {
  const navigate = useNavigate();
  const location = useLocation();
  const user = useAuthStore((s) => s.user);
  const lastError = useAuthStore((s) => s.lastError);
  const role = hostRole();
  const from = (location.state as { from?: string } | null)?.from;
  const home = from ?? (role ? HOME_BY_ROLE[role] : "/");

  const [step, setStep] = useState<"phone" | "code" | "name">("phone");
  const [national, setNational] = useState("");
  const [otp, setOtp] = useState<OtpRequestResponse | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);
  const [name, setName] = useState("");
  const phoneRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  // Фокус в главное поле шага (вместо autoFocus — явно, при смене шага)
  useEffect(() => {
    if (step === "phone") phoneRef.current?.focus();
    if (step === "name") nameRef.current?.focus();
  }, [step]);
  const resendIn = useCountdown(otp?.resendAvailableAt ?? null);
  const updateMe = useUpdateMe();
  const inbox = useSmsInbox(import.meta.env.DEV && step === "code");

  // Dev-подсказка: код из «Входящих SMS» для этого номера (по последним 4 цифрам маски)
  const devCode = useMemo(() => {
    const tail = `${national.slice(5, 7)}-${national.slice(7, 9)}`;
    const sms = inbox.data?.items.find((m) => m.toMasked.endsWith(tail));
    return sms ? (/\b(\d{6})\b/.exec(sms.text)?.[1] ?? null) : null;
  }, [inbox.data, national]);

  // Уже вошли (например, в соседней вкладке этого origin) — уходим со страницы входа.
  // Только на шаге телефона: после проверки кода новый пользователь ещё должен ввести имя.
  useEffect(() => {
    if (user && step === "phone") navigate(home, { replace: true });
  }, [user, step, home, navigate]);

  async function sendCode(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setOtp(await requestOtp(`+998${national}`));
      setCode("");
      setAttemptsLeft(null);
      setStep("code");
    } catch (err) {
      if (isApiError(err, "OTP_RESEND_TOO_EARLY")) {
        const at = (err.details as { resendAvailableAt?: string } | undefined)?.resendAvailableAt ?? null;
        setOtp((prev) => (prev && at ? { ...prev, resendAvailableAt: at } : prev));
        if (otp) setStep("code");
      }
      setError(err instanceof Error ? err.message : "Не удалось отправить код");
    } finally {
      setBusy(false);
    }
  }

  async function checkCode(value: string) {
    if (!otp || value.length !== CODE_LENGTH) return;
    setBusy(true);
    setError(null);
    try {
      const res = await verifyOtp(otp.otpRequestId, value);
      if (res.user.isNew || !res.user.displayName) setStep("name");
      else navigate(home, { replace: true });
    } catch (err) {
      setCode("");
      if (isApiError(err, "OTP_INVALID")) {
        setAttemptsLeft((err.details as { attemptsLeft?: number } | undefined)?.attemptsLeft ?? null);
      }
      if (isApiError(err, "OTP_EXPIRED") || isApiError(err, "OTP_TOO_MANY_ATTEMPTS"))
        setOtp((p) => (p ? { ...p, resendAvailableAt: new Date().toISOString() } : p));
      setError(err instanceof Error ? err.message : "Не удалось проверить код");
    } finally {
      setBusy(false);
    }
  }

  return (
    <RoleLayout screen={role ?? "dev"}>
      <div className="auth-page">
        <div className="card auth-card">
          {lastError && SESSION_MESSAGES[lastError] && step === "phone" && (
            <div className="banner banner--warn">{SESSION_MESSAGES[lastError]}</div>
          )}

          {step === "phone" && (
            <form className="list" onSubmit={sendCode}>
              <h2 className="auth-card__title">Вход по номеру телефона</h2>
              <label className="field">
                <span>Телефон</span>
                <input
                  className="input input--lg"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="+998 90 123 45 67"
                  value={national ? formatUz(national) : ""}
                  onChange={(e) => setNational(nationalDigits(e.target.value))}
                  ref={phoneRef}
                />
              </label>
              <div className="muted">Пришлём SMS с 6-значным кодом. Новый номер — это сразу регистрация.</div>
              {error && <div className="form-error">{error}</div>}
              <button type="submit" className="btn btn--accent btn--block" disabled={busy || national.length !== 9}>
                {busy ? "Отправляю…" : "Получить код"}
              </button>
            </form>
          )}

          {step === "code" && otp && (
            <div className="list">
              <h2 className="auth-card__title">Код из SMS</h2>
              <div className="muted">
                Отправили на {formatUz(national)} ·{" "}
                <button type="button" className="link-btn" onClick={() => setStep("phone")}>
                  изменить номер
                </button>
              </div>
              <CodeCells
                value={code}
                disabled={busy}
                onChange={(v) => {
                  setCode(v);
                  if (v.length === CODE_LENGTH) void checkCode(v);
                }}
              />
              {attemptsLeft !== null && <div className="muted">Осталось попыток: {attemptsLeft}</div>}
              {error && <div className="form-error">{error}</div>}
              {devCode && (
                <div className="banner">
                  Dev: код из «Входящих SMS» — <code>{devCode}</code>{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      setCode(devCode);
                      void checkCode(devCode);
                    }}
                  >
                    подставить
                  </button>
                </div>
              )}
              <button
                type="button"
                className="btn btn--block"
                disabled={busy || resendIn > 0}
                onClick={() => sendCode()}
              >
                {resendIn > 0
                  ? `Отправить снова через 0:${String(resendIn).padStart(2, "0")}`
                  : "Отправить код ещё раз"}
              </button>
            </div>
          )}

          {step === "name" && (
            <form
              className="list"
              onSubmit={async (e) => {
                e.preventDefault();
                await updateMe.mutateAsync(name.trim());
                navigate(home, { replace: true });
              }}
            >
              <h2 className="auth-card__title">Как к вам обращаться?</h2>
              <div className="muted">Имя увидит водитель в заказе.</div>
              <input
                className="input input--lg"
                autoComplete="given-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                ref={nameRef}
              />
              {updateMe.isError && <div className="form-error">{updateMe.error.message}</div>}
              <button
                type="submit"
                className="btn btn--accent btn--block"
                disabled={!name.trim() || updateMe.isPending}
              >
                Продолжить
              </button>
              <button type="button" className="link-btn" onClick={() => navigate(home, { replace: true })}>
                Пропустить
              </button>
            </form>
          )}
        </div>

        {step === "phone" && <QuickLogin />}
      </div>
    </RoleLayout>
  );
}
