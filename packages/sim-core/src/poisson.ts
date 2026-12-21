import { SeededRng } from "./prng";

/**
 * Детерминированный 32-битный FNV-1a хэш для создания независимого потока ГПСЧ
 * на каждого агента (глобальное зерно + ID агента). Добавление или удаление одного агента
 * не меняет последовательности случайных чисел остальных агентов.
 */
export function deriveAgentSeed(globalSeed: number, agentId: string): number {
  let h = (2166136261 ^ (globalSeed >>> 0)) >>> 0;
  for (let i = 0; i < agentId.length; i++) {
    h ^= agentId.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h === 0 ? 1 : h;
}

export function deriveAgentRng(globalSeed: number, agentId: string): SeededRng {
  return new SeededRng(deriveAgentSeed(globalSeed, agentId));
}

/**
 * Неоднородный пуассоновский процесс методом прореживания Льюиса–Шедлера (Lewis-Shedler thinning).
 * Возвращает отсортированный список времён событий (в секундах) на интервале [0, durationS).
 *
 * @param durationS длительность интервала, с
 * @param lambdaMax верхняя оценка интенсивности λ(t), событий/с (должна быть >= lambda(t) для всех t)
 * @param lambda функция интенсивности λ(t) в момент t (с)
 * @param rng генератор случайных чисел
 */
export function generateNonHomogeneousPoisson(
  durationS: number,
  lambdaMax: number,
  lambda: (tS: number) => number,
  rng: SeededRng,
): number[] {
  if (durationS <= 0 || lambdaMax <= 0) return [];
  const arrivals: number[] = [];
  let t = 0;
  while (t < durationS) {
    const u = Math.max(1e-12, rng.next());
    t += -Math.log(u) / lambdaMax;
    if (t >= durationS) break;
    const rate = Math.max(0, lambda(t));
    if (rng.next() * lambdaMax <= rate) {
      arrivals.push(t);
    }
  }
  return arrivals;
}

/** Стандартная нормальная величина N(0, 1) (Бокс–Мюллер). */
export function sampleNormal(rng: SeededRng): number {
  const u1 = Math.max(1e-12, rng.next());
  const u2 = rng.next();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Логнормальное время терпения пассажира (по умолчанию медиана ~150 с, ограничено [30, 600]). */
export function samplePassengerPatienceS(rng: SeededRng, medianS = 150, sigma = 0.45): number {
  const mu = Math.log(medianS);
  const raw = Math.exp(mu + sigma * sampleNormal(rng));
  return Math.round(Math.max(30, Math.min(600, raw)));
}

/**
 * Логистическая модель принятия оффера водителем:
 * P(accept) = 1 / (1 + exp(-(a - b * etaMin + c * priceThousandsUzs)))
 */
export function driverAcceptProbability(etaS: number, priceMinor: number, baseLogit = 2.0): number {
  const etaMin = etaS / 60;
  const priceK = priceMinor / 100_000; // тысячи сумов (1 сум = 100 тийинов)
  const z = baseLogit - 0.24 * etaMin + 0.03 * priceK;
  return 1 / (1 + Math.exp(-z));
}

export interface ZoneNode {
  id: string;
  lat: number;
  lon: number;
  attractiveness: number;
}

/**
 * Гравитационная модель выбора зоны назначения:
 * P(j | i) ∝ attractiveness_j * exp(-beta * distKm(i, j))
 */
export function sampleGravityDestination(
  origin: ZoneNode,
  zones: ZoneNode[],
  rng: SeededRng,
  betaPerKm = 0.18,
): ZoneNode {
  const weights: number[] = [];
  let sum = 0;
  for (const z of zones) {
    const dLat = (z.lat - origin.lat) * 111.32;
    const dLon = (z.lon - origin.lon) * 111.32 * Math.cos((origin.lat * Math.PI) / 180);
    const distKm = Math.hypot(dLat, dLon);
    // Слегка снижаем вес самой стартовой зоны, чтобы поездки были межрайонными
    const samePenalty = z.id === origin.id ? 0.25 : 1.0;
    const w = Math.max(1e-6, z.attractiveness * samePenalty * Math.exp(-betaPerKm * distKm));
    weights.push(w);
    sum += w;
  }
  let r = rng.next() * sum;
  for (let i = 0; i < zones.length; i++) {
    r -= weights[i] ?? 0;
    if (r <= 0) return zones[i] ?? origin;
  }
  return zones[zones.length - 1] ?? origin;
}
