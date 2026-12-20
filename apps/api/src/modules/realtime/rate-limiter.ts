/**
 * Лёгкий per-socket Token Bucket в памяти процесса API:
 * сокет всегда живёт на одном инстансе, поэтому Redis для защиты от флуда одного сокета избыточен.
 * Дефолт: 20 событий/с, всплеск 40; после 5 нарушений сокет принудительно закрывается.
 */
export class SocketRateLimiter {
  private tokens: number;
  private lastRefillMs: number;
  private violations = 0;

  constructor(
    private readonly capacity = 40,
    private readonly refillPerSec = 20,
    private readonly maxViolations = 5,
    nowMs = Date.now(),
  ) {
    this.tokens = capacity;
    this.lastRefillMs = nowMs;
  }

  consume(nowMs = Date.now()): { allowed: boolean; disconnect: boolean; violations: number } {
    const elapsedS = Math.max(0, (nowMs - this.lastRefillMs) / 1000);
    this.tokens = Math.min(this.capacity, this.tokens + elapsedS * this.refillPerSec);
    this.lastRefillMs = nowMs;

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { allowed: true, disconnect: false, violations: this.violations };
    }

    this.violations += 1;
    return {
      allowed: false,
      disconnect: this.violations >= this.maxViolations,
      violations: this.violations,
    };
  }

  recordProtocolViolation(): { disconnect: boolean; violations: number } {
    this.violations += 1;
    return {
      disconnect: this.violations >= this.maxViolations,
      violations: this.violations,
    };
  }
}
