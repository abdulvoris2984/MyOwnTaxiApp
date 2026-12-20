/**
 * Детерминированный ГПСЧ mulberry32: одинаковое зерно (seed) даёт идентичную последовательность
 * маршрутов, светофоров и шума GPS — баги симуляции воспроизводятся 1-в-1.
 */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Равномерное число в [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Стандартное нормальное распределение N(0, 1) — преобразование Бокса — Мюллера. */
  nextGaussian(): number {
    const u1 = Math.max(1e-12, this.next());
    const u2 = this.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  /** Равномерное число в [min, max). */
  range(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  /** Целое число в [min, max] включительно. */
  int(min: number, max: number): number {
    return Math.floor(this.range(min, max + 1));
  }
}
