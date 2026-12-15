/**
 * Абстракция времени. В доменном коде запрещено вызывать Date.now() напрямую:
 * в тестах часы можно заморозить или сдвинуть, а в Фазе 13 — ускорить для симуляции.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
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
}
