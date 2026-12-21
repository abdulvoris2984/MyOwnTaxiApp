/**
 * Абстракция времени. В доменном коде запрещено вызывать Date.now() напрямую:
 * в тестах часы можно заморозить или сдвинуть, а в Фазе 13 — ускорить для симуляции (SimClock).
 */
export interface ClockState {
  mode: "system" | "sim";
  speed: number;
  paused: boolean;
  nowIso: string;
}

export interface Clock {
  now(): Date;
  /** Масштабировать бизнес-длительность (TTL/таймауты) согласно TIME_SCALE виртуальных часов. */
  scaleDurationMs?(durationMs: number): number;
  getState?(): ClockState;
}

export const systemClock: Clock = {
  now: () => new Date(),
  scaleDurationMs: (ms) => ms,
  getState: () => ({ mode: "system", speed: 1, paused: false, nowIso: new Date().toISOString() }),
};

/** Часы для тестов: время стоит, пока его явно не сдвинут. */
export class FixedClock implements Clock {
  constructor(private current: Date) {}
  now(): Date {
    return new Date(this.current);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
  scaleDurationMs(ms: number): number {
    return ms;
  }
  getState(): ClockState {
    return { mode: "sim", speed: 1, paused: true, nowIso: this.current.toISOString() };
  }
}

/**
 * Управляемые виртуальные часы для Фазы 13 (CLOCK_MODE=sim).
 * В режиме mode="system" работают как обычные системные часы; в mode="sim" поддерживают speed ×1..×20 и паузу.
 */
export class SimClock implements Clock {
  private mode: "system" | "sim" = "system";
  private speed = 1;
  private paused = false;
  private realAnchorMs = Date.now();
  private simAnchorMs = Date.now();

  now(): Date {
    if (this.mode === "system") return new Date();
    if (this.paused) return new Date(this.simAnchorMs);
    const elapsedReal = Date.now() - this.realAnchorMs;
    return new Date(this.simAnchorMs + Math.round(elapsedReal * this.speed));
  }

  scaleDurationMs(durationMs: number): number {
    if (this.mode === "system" || this.speed <= 1) return durationMs;
    return Math.max(50, Math.round(durationMs / this.speed));
  }

  configure(patch: { mode?: "system" | "sim"; speed?: number; paused?: boolean; simNowIso?: string }): ClockState {
    const currentVirtualMs = this.now().getTime();
    this.realAnchorMs = Date.now();
    this.simAnchorMs = patch.simNowIso ? Date.parse(patch.simNowIso) : currentVirtualMs;
    if (patch.mode !== undefined) {
      this.mode = patch.mode;
      if (this.mode === "system") {
        this.speed = 1;
        this.paused = false;
        this.simAnchorMs = Date.now();
      }
    }
    if (patch.speed !== undefined) {
      this.speed = Math.max(1, Math.min(60, patch.speed));
    }
    if (patch.paused !== undefined) {
      this.paused = patch.paused;
    }
    return this.getState();
  }

  getState(): ClockState {
    return {
      mode: this.mode,
      speed: this.speed,
      paused: this.paused,
      nowIso: this.now().toISOString(),
    };
  }
}
