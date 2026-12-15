import type { CircuitState } from "@taxi/contracts";
import type { Clock } from "../clock";

export class CircuitOpenError extends Error {
  constructor(
    public readonly breakerName: string,
    public readonly openedUntil: Date | null,
  ) {
    super(`Circuit breaker «${breakerName}» открыт`);
    this.name = "CircuitOpenError";
  }
}

export type CircuitBreakerOptions = {
  name: string;
  clock: Clock;
  /** Сколько подряд ошибок переводят выключатель из closed в open. */
  failureThreshold?: number;
  /** Пауза в состоянии open до пробного запроса (half-open), мс. */
  cooldownMs?: number;
  /** Размер окна последних успешных задержек для расчёта медианы p50Ms. */
  latencyWindowSize?: number;
};

export type CircuitBreakerSnapshot = {
  state: CircuitState;
  failures: number;
  p50Ms: number | null;
  p95Ms: number | null;
  lastError: string | null;
  openedUntil: string | null;
};

/**
 * Автоматический выключатель (Circuit Breaker): closed → open → half-open.
 * Живёт в памяти процесса: каждый инстанс API сам видит ошибки до внешней зависимости
 * и мгновенно перестаёт ждать её таймаутов, переключаясь на запасной путь.
 */
export class CircuitBreaker {
  private readonly name: string;
  private readonly clock: Clock;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly latencyWindowSize: number;

  private state: CircuitState = "closed";
  private failures = 0;
  private openedUntilMs: number | null = null;
  private halfOpenProbeInFlight = false;
  private lastError: string | null = null;
  private readonly durationsMs: number[] = [];

  constructor(opts: CircuitBreakerOptions) {
    this.name = opts.name;
    this.clock = opts.clock;
    this.failureThreshold = opts.failureThreshold ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 15_000;
    this.latencyWindowSize = opts.latencyWindowSize ?? 50;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const nowMs = this.clock.now().getTime();

    if (this.state === "open") {
      if (this.openedUntilMs !== null && nowMs < this.openedUntilMs) {
        throw new CircuitOpenError(this.name, new Date(this.openedUntilMs));
      }
      this.state = "half-open";
      this.halfOpenProbeInFlight = false;
    }

    if (this.state === "half-open") {
      if (this.halfOpenProbeInFlight) {
        // Пока идёт один пробный запрос, остальные не бьют в восстанавливающийся сервис
        throw new CircuitOpenError(this.name, this.openedUntilMs !== null ? new Date(this.openedUntilMs) : null);
      }
      this.halfOpenProbeInFlight = true;
    }

    const startedMs = performance.now();
    try {
      const result = await fn();
      this.recordDuration(Math.round(performance.now() - startedMs));
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure(err);
      throw err;
    }
  }

  /** Принудительно открыть выключатель (для dev-панели и тестов деградации). */
  forceOpen(durationMs = this.cooldownMs, reason = "Принудительно открыт через dev API"): void {
    this.state = "open";
    this.halfOpenProbeInFlight = false;
    this.failures = Math.max(this.failures, this.failureThreshold);
    this.lastError = reason;
    this.openedUntilMs = this.clock.now().getTime() + durationMs;
  }

  reset(): void {
    this.state = "closed";
    this.failures = 0;
    this.openedUntilMs = null;
    this.halfOpenProbeInFlight = false;
    this.lastError = null;
  }

  snapshot(): CircuitBreakerSnapshot {
    const nowMs = this.clock.now().getTime();
    // Если пауза уже истекла, снаружи видно готовность к пробному запросу (half-open)
    const effectiveState: CircuitState =
      this.state === "open" && this.openedUntilMs !== null && nowMs >= this.openedUntilMs ? "half-open" : this.state;

    return {
      state: effectiveState,
      failures: this.failures,
      p50Ms: this.computePercentileMs(0.5),
      p95Ms: this.computePercentileMs(0.95),
      lastError: this.lastError,
      openedUntil:
        effectiveState === "open" && this.openedUntilMs !== null ? new Date(this.openedUntilMs).toISOString() : null,
    };
  }

  private onSuccess(): void {
    this.state = "closed";
    this.failures = 0;
    this.openedUntilMs = null;
    this.halfOpenProbeInFlight = false;
  }

  private onFailure(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.lastError = msg;
    this.failures += 1;
    this.halfOpenProbeInFlight = false;

    if (this.state === "half-open" || this.failures >= this.failureThreshold) {
      this.state = "open";
      this.openedUntilMs = this.clock.now().getTime() + this.cooldownMs;
    }
  }

  private recordDuration(ms: number): void {
    this.durationsMs.push(Math.max(0, ms));
    if (this.durationsMs.length > this.latencyWindowSize) {
      this.durationsMs.shift();
    }
  }

  private computePercentileMs(quantile: number): number | null {
    if (this.durationsMs.length === 0) return null;
    const sorted = [...this.durationsMs].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * quantile) - 1));
    return sorted[idx] ?? null;
  }
}
