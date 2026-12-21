import { haversineMeters } from "@taxi/geo";
import { bootstrapPairedDiffCI, giniCoefficient, solveBatchWithUnmatchedPenalty, solveGreedy } from "@taxi/matching";
import {
  deriveAgentRng,
  driverAcceptProbability,
  generateNonHomogeneousPoisson,
  sampleGravityDestination,
  samplePassengerPatienceS,
  type ZoneNode,
} from "./poisson";
import { SeededRng } from "./prng";

export type DesScenarioName = "normal" | "rush_hour" | "stadium" | "rainy_friday" | "osrm_outage";
export type DesStrategy = "sequential" | "batch_greedy" | "batch_hungarian";

export interface DesConfig {
  scenario: DesScenarioName;
  strategy: DesStrategy;
  seed: number;
  durationS?: number;
  driversCount?: number;
  batchWindowS?: number;
}

export interface DesScenarioSpec {
  name: DesScenarioName;
  title: string;
  baseOrdersPerMin: number;
  driversCount: number;
  speedFactor: number; // < 1 в дождь или час пик
  surgeMultiplier: number;
  spikeStartS?: number;
  spikeEndS?: number;
  spikeMultiplier?: number;
  osrmOutageStartS?: number;
  osrmOutageEndS?: number;
}

/** 6 характерных зон Ташкента для гравитационной модели OD. */
const TASHKENT_ZONES: ZoneNode[] = [
  { id: "amir_temur", lat: 41.3111, lon: 69.2797, attractiveness: 2.2 },
  { id: "chorsu", lat: 41.3266, lon: 69.2367, attractiveness: 1.7 },
  { id: "chilonzor", lat: 41.2858, lon: 69.2036, attractiveness: 1.6 },
  { id: "yunusobod", lat: 41.3665, lon: 69.2932, attractiveness: 1.5 },
  { id: "airport", lat: 41.2579, lon: 69.2812, attractiveness: 1.4 },
  { id: "bunyodkor_stadium", lat: 41.2798, lon: 69.2122, attractiveness: 1.9 },
];

export const DES_SCENARIOS: Record<DesScenarioName, DesScenarioSpec> = {
  normal: {
    name: "normal",
    title: "Обычный день в Ташкенте",
    baseOrdersPerMin: 8,
    driversCount: 30,
    speedFactor: 1.0,
    surgeMultiplier: 1.0,
  },
  rush_hour: {
    name: "rush_hour",
    title: "Вечерний час пик (трафик ×0.75, спрос ×1.6)",
    baseOrdersPerMin: 13,
    driversCount: 32,
    speedFactor: 0.75,
    surgeMultiplier: 1.35,
  },
  stadium: {
    name: "stadium",
    title: "Конец матча у стадиона Бунёдкор (резкий всплеск ×3.5)",
    baseOrdersPerMin: 7,
    driversCount: 35,
    speedFactor: 0.85,
    surgeMultiplier: 1.8,
    spikeStartS: 600,
    spikeEndS: 1500,
    spikeMultiplier: 3.5,
  },
  rainy_friday: {
    name: "rainy_friday",
    title: "Дождливая пятница (скорость ×0.8, спрос ×1.4)",
    baseOrdersPerMin: 11.5,
    driversCount: 28,
    speedFactor: 0.8,
    surgeMultiplier: 1.5,
  },
  osrm_outage: {
    name: "osrm_outage",
    title: "Отказ OSRM на 10 минут (деградация котировок)",
    baseOrdersPerMin: 9,
    driversCount: 30,
    speedFactor: 0.9,
    surgeMultiplier: 1.0,
    osrmOutageStartS: 900,
    osrmOutageEndS: 1500,
  },
};

interface DesEvent {
  timeS: number;
  seq: number;
  kind: "order_arrived" | "batch_tick" | "trip_finished" | "order_expired";
  entityId: string;
}

/** Бинарная мин-куча очереди дискретных событий (детерминированный порядок по (timeS, seq)). */
class MinHeap<T extends { timeS: number; seq: number }> {
  private items: T[] = [];
  get size(): number {
    return this.items.length;
  }
  push(item: T): void {
    this.items.push(item);
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.less(i, p)) {
        this.swap(i, p);
        i = p;
      } else break;
    }
  }
  pop(): T | undefined {
    const first = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last) {
      this.items[0] = last;
      let i = 0;
      const n = this.items.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && this.less(l, smallest)) smallest = l;
        if (r < n && this.less(r, smallest)) smallest = r;
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return first;
  }
  private less(i: number, j: number): boolean {
    const a = this.items[i] as T;
    const b = this.items[j] as T;
    return a.timeS !== b.timeS ? a.timeS < b.timeS : a.seq < b.seq;
  }
  private swap(i: number, j: number): void {
    const tmp = this.items[i] as T;
    this.items[i] = this.items[j] as T;
    this.items[j] = tmp;
  }
}

interface SimDriver {
  id: string;
  lat: number;
  lon: number;
  free: boolean;
  idleSinceS: number;
  earningsMinor: number;
  tripsCompleted: number;
  rng: SeededRng;
}

interface SimOrder {
  id: string;
  createdS: number;
  patienceDeadlineS: number;
  pickupLat: number;
  pickupLon: number;
  dropoffLat: number;
  dropoffLon: number;
  tripDistM: number;
  fareMinor: number;
  status: "waiting" | "assigned" | "expired" | "rejected_outage";
}

export interface DesMetrics {
  scenario: DesScenarioName;
  strategy: DesStrategy;
  seed: number;
  durationS: number;
  totalOrders: number;
  assignedOrders: number;
  expiredOrders: number;
  outageRejectedOrders: number;
  assignedRate: number;
  meanPickupEtaS: number;
  p50PickupEtaS: number;
  p95PickupEtaS: number;
  meanWaitToAssignS: number;
  earningsGini: number;
  totalDriverEarningsMinor: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 10) / 10;
}

/**
 * Детерминированная офлайн-симуляция города (Discrete-Event Simulation).
 * Одинаковый набор параметров (scenario, strategy, seed, durationS) гарантирует побайтно одинаковый результат.
 */
export function runDesSimulation(cfg: DesConfig): DesMetrics {
  const spec = DES_SCENARIOS[cfg.scenario];
  const durationS = cfg.durationS ?? 1800; // 30 виртуальных минут по умолчанию
  const driversCount = cfg.driversCount ?? spec.driversCount;
  const batchWindowS = cfg.batchWindowS ?? 5;
  const baseSpeedMps = 9.5 * spec.speedFactor; // средняя городская скорость по дорогам с извилистостью

  const arrivalRng = new SeededRng(cfg.seed ^ 0x51a7e1);
  const drivers: SimDriver[] = [];
  for (let i = 0; i < driversCount; i++) {
    const id = `drv-${i}`;
    const rng = deriveAgentRng(cfg.seed, id);
    const z = TASHKENT_ZONES[i % TASHKENT_ZONES.length] as ZoneNode;
    drivers.push({
      id,
      lat: z.lat + rng.range(-0.015, 0.015),
      lon: z.lon + rng.range(-0.018, 0.018),
      free: true,
      idleSinceS: 0,
      earningsMinor: 0,
      tripsCompleted: 0,
      rng,
    });
  }

  const baseLambda = spec.baseOrdersPerMin / 60;
  const maxMult = spec.spikeMultiplier ?? 1;
  const arrivals = generateNonHomogeneousPoisson(
    durationS,
    baseLambda * maxMult,
    (t) => {
      if (
        spec.spikeStartS !== undefined &&
        spec.spikeEndS !== undefined &&
        t >= spec.spikeStartS &&
        t <= spec.spikeEndS
      ) {
        return baseLambda * maxMult;
      }
      return baseLambda;
    },
    arrivalRng,
  );

  const heap = new MinHeap<DesEvent>();
  let seq = 0;
  const orders = new Map<string, SimOrder>();

  for (let i = 0; i < arrivals.length; i++) {
    const t = arrivals[i] ?? 0;
    const id = `ord-${i}`;
    const rng = deriveAgentRng(cfg.seed, id);
    const isSpike =
      spec.spikeStartS !== undefined && spec.spikeEndS !== undefined && t >= spec.spikeStartS && t <= spec.spikeEndS;
    const origin =
      isSpike && rng.next() < 0.65
        ? (TASHKENT_ZONES.find((z) => z.id === "bunyodkor_stadium") ?? (TASHKENT_ZONES[0] as ZoneNode))
        : (TASHKENT_ZONES[rng.int(0, TASHKENT_ZONES.length - 1)] as ZoneNode);
    const dest = sampleGravityDestination(origin, TASHKENT_ZONES, rng);

    const pickupLat = origin.lat + rng.range(-0.008, 0.008);
    const pickupLon = origin.lon + rng.range(-0.009, 0.009);
    const dropoffLat = dest.lat + rng.range(-0.008, 0.008);
    const dropoffLon = dest.lon + rng.range(-0.009, 0.009);
    const straightM = haversineMeters({ lat: pickupLat, lon: pickupLon }, { lat: dropoffLat, lon: dropoffLon });
    const tripDistM = Math.max(800, Math.round(straightM * 1.28));
    const fareMinor = Math.round((800_000 + (tripDistM / 1000) * 250_000) * spec.surgeMultiplier);
    const patienceS = samplePassengerPatienceS(rng);

    orders.set(id, {
      id,
      createdS: t,
      patienceDeadlineS: t + patienceS,
      pickupLat,
      pickupLon,
      dropoffLat,
      dropoffLon,
      tripDistM,
      fareMinor,
      status: "waiting",
    });
    heap.push({ timeS: t, seq: ++seq, kind: "order_arrived", entityId: id });
    heap.push({ timeS: t + patienceS, seq: ++seq, kind: "order_expired", entityId: id });
  }

  if (cfg.strategy !== "sequential") {
    for (let t = batchWindowS; t <= durationS + 180; t += batchWindowS) {
      heap.push({ timeS: t, seq: ++seq, kind: "batch_tick", entityId: "batch" });
    }
  }

  const waitingIds = new Set<string>();
  const pickupEtas: number[] = [];
  const waitTimes: number[] = [];
  let outageRejectedOrders = 0;

  const estimateEtaS = (d: SimDriver, o: SimOrder): number => {
    const distM = haversineMeters({ lat: d.lat, lon: d.lon }, { lat: o.pickupLat, lon: o.pickupLon }) * 1.25;
    return Math.max(30, distM / baseSpeedMps);
  };

  const assignPair = (nowS: number, order: SimOrder, driver: SimDriver, etaS: number): boolean => {
    const acceptP = driverAcceptProbability(etaS, order.fareMinor);
    if (driver.rng.next() > acceptP) return false;
    order.status = "assigned";
    waitingIds.delete(order.id);
    driver.free = false;
    pickupEtas.push(etaS);
    waitTimes.push(Math.max(0, nowS - order.createdS));
    const tripS = order.tripDistM / baseSpeedMps + 60; // +60 с посадка/высадка
    driver.earningsMinor += Math.round(order.fareMinor * 0.8);
    driver.tripsCompleted += 1;
    driver.lat = order.dropoffLat;
    driver.lon = order.dropoffLon;
    heap.push({ timeS: nowS + etaS + tripS, seq: ++seq, kind: "trip_finished", entityId: driver.id });
    return true;
  };

  const trySequentialAssign = (nowS: number, order: SimOrder): void => {
    const freeDrivers = drivers.filter((d) => d.free);
    if (freeDrivers.length === 0) return;
    freeDrivers.sort((a, b) => estimateEtaS(a, order) - estimateEtaS(b, order));
    for (const d of freeDrivers.slice(0, 4)) {
      const eta = estimateEtaS(d, order);
      if (eta > 900) break;
      if (assignPair(nowS, order, d, eta)) return;
    }
  };

  while (heap.size > 0) {
    const ev = heap.pop() as DesEvent;
    if (ev.kind === "order_arrived") {
      const order = orders.get(ev.entityId);
      if (!order) continue;
      if (
        spec.osrmOutageStartS !== undefined &&
        spec.osrmOutageEndS !== undefined &&
        ev.timeS >= spec.osrmOutageStartS &&
        ev.timeS <= spec.osrmOutageEndS
      ) {
        order.status = "rejected_outage";
        outageRejectedOrders += 1;
        continue;
      }
      waitingIds.add(order.id);
      if (cfg.strategy === "sequential") {
        trySequentialAssign(ev.timeS, order);
      }
    } else if (ev.kind === "order_expired") {
      const order = orders.get(ev.entityId);
      if (order && order.status === "waiting") {
        order.status = "expired";
        waitingIds.delete(order.id);
      }
    } else if (ev.kind === "trip_finished") {
      const driver = drivers.find((d) => d.id === ev.entityId);
      if (!driver) continue;
      driver.free = true;
      driver.idleSinceS = ev.timeS;
      if (cfg.strategy === "sequential" && waitingIds.size > 0) {
        let bestOrder: SimOrder | null = null;
        let bestEta = Number.POSITIVE_INFINITY;
        for (const oid of waitingIds) {
          const o = orders.get(oid);
          if (o?.status !== "waiting") continue;
          const eta = estimateEtaS(driver, o);
          if (eta < bestEta && eta <= 900) {
            bestEta = eta;
            bestOrder = o;
          }
        }
        if (bestOrder) assignPair(ev.timeS, bestOrder, driver, bestEta);
      }
    } else if (ev.kind === "batch_tick") {
      const freeDrivers = drivers.filter((d) => d.free);
      const waitingOrders = [...waitingIds]
        .map((id) => orders.get(id))
        .filter((o): o is SimOrder => Boolean(o && o.status === "waiting"));
      if (freeDrivers.length === 0 || waitingOrders.length === 0) continue;

      const costs: number[][] = waitingOrders.map((o) =>
        freeDrivers.map((d) => {
          const eta = estimateEtaS(d, o);
          if (eta > 900) return Number.POSITIVE_INFINITY;
          const idleS = Math.max(0, ev.timeS - d.idleSinceS);
          return Math.max(1, eta - Math.min(30, idleS * 0.05));
        }),
      );

      if (cfg.strategy === "batch_hungarian") {
        const penalties = waitingOrders.map((o) => 600 + Math.max(0, ev.timeS - o.createdS) * 3);
        const res = solveBatchWithUnmatchedPenalty(costs, penalties);
        for (const a of res.pairs) {
          const o = waitingOrders[a.row];
          const d = freeDrivers[a.col];
          if (o && d && o.status === "waiting" && d.free) {
            assignPair(ev.timeS, o, d, estimateEtaS(d, o));
          }
        }
      } else {
        const res = solveGreedy(costs);
        for (const a of res.pairs) {
          const o = waitingOrders[a.row];
          const d = freeDrivers[a.col];
          if (o && d && o.status === "waiting" && d.free) {
            assignPair(ev.timeS, o, d, estimateEtaS(d, o));
          }
        }
      }
    }
  }

  // Все оставшиеся waiting на конце окна считаем истёкшими
  for (const oid of waitingIds) {
    const o = orders.get(oid);
    if (o && o.status === "waiting") o.status = "expired";
  }

  const totalOrders = orders.size;
  const assignedOrders = pickupEtas.length;
  const expiredOrders = totalOrders - assignedOrders - outageRejectedOrders;
  const sortedEtas = [...pickupEtas].sort((a, b) => a - b);
  const meanPickupEtaS =
    pickupEtas.length > 0 ? Math.round((pickupEtas.reduce((s, v) => s + v, 0) / pickupEtas.length) * 10) / 10 : 0;
  const meanWaitToAssignS =
    waitTimes.length > 0 ? Math.round((waitTimes.reduce((s, v) => s + v, 0) / waitTimes.length) * 10) / 10 : 0;

  return {
    scenario: cfg.scenario,
    strategy: cfg.strategy,
    seed: cfg.seed,
    durationS,
    totalOrders,
    assignedOrders,
    expiredOrders,
    outageRejectedOrders,
    assignedRate: totalOrders > 0 ? Math.round((assignedOrders / totalOrders) * 1000) / 1000 : 0,
    meanPickupEtaS,
    p50PickupEtaS: percentile(sortedEtas, 50),
    p95PickupEtaS: percentile(sortedEtas, 95),
    meanWaitToAssignS,
    earningsGini: Math.round(giniCoefficient(drivers.map((d) => d.earningsMinor)) * 1000) / 1000,
    totalDriverEarningsMinor: drivers.reduce((s, d) => s + d.earningsMinor, 0),
  };
}

export interface PairedExperimentReport {
  scenario: DesScenarioName;
  seeds: number[];
  durationS: number;
  strategies: Record<
    DesStrategy,
    {
      meanAssignedRate: number;
      meanPickupEtaS: number;
      meanP95EtaS: number;
      meanGini: number;
    }
  >;
  hungarianVsSequentialEtaDiffCI: { mean: number; lower: number; upper: number };
  hungarianVsGreedyEtaDiffCI: { mean: number; lower: number; upper: number };
}

/** Запускает парный эксперимент по набору зёрен для всех 3 стратегий + считает 95% бутстрэп ДИ. */
export function runPairedDesExperiment(
  scenario: DesScenarioName,
  seeds: number[],
  durationS = 1800,
): PairedExperimentReport {
  const byStrategy: Record<DesStrategy, DesMetrics[]> = {
    sequential: [],
    batch_greedy: [],
    batch_hungarian: [],
  };

  for (const seed of seeds) {
    for (const strategy of ["sequential", "batch_greedy", "batch_hungarian"] as DesStrategy[]) {
      byStrategy[strategy].push(runDesSimulation({ scenario, strategy, seed, durationS }));
    }
  }

  const avg = (arr: number[]) =>
    arr.length > 0 ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 1000) / 1000 : 0;

  const summarize = (list: DesMetrics[]) => ({
    meanAssignedRate: avg(list.map((m) => m.assignedRate)),
    meanPickupEtaS: Math.round(avg(list.map((m) => m.meanPickupEtaS)) * 10) / 10,
    meanP95EtaS: Math.round(avg(list.map((m) => m.p95PickupEtaS)) * 10) / 10,
    meanGini: avg(list.map((m) => m.earningsGini)),
  });

  const ciSeed = seeds[0] ?? 42;
  const hungEtas = byStrategy.batch_hungarian.map((m) => m.meanPickupEtaS);
  const seqEtas = byStrategy.sequential.map((m) => m.meanPickupEtaS);
  const greedyEtas = byStrategy.batch_greedy.map((m) => m.meanPickupEtaS);

  const ciSeq = bootstrapPairedDiffCI(seqEtas, hungEtas, 500, ciSeed);
  const ciGreedy = bootstrapPairedDiffCI(greedyEtas, hungEtas, 500, ciSeed + 1);

  return {
    scenario,
    seeds,
    durationS,
    strategies: {
      sequential: summarize(byStrategy.sequential),
      batch_greedy: summarize(byStrategy.batch_greedy),
      batch_hungarian: summarize(byStrategy.batch_hungarian),
    },
    hungarianVsSequentialEtaDiffCI: {
      mean: Math.round(ciSeq.meanDiff * 10) / 10,
      lower: Math.round(ciSeq.ci95[0] * 10) / 10,
      upper: Math.round(ciSeq.ci95[1] * 10) / 10,
    },
    hungarianVsGreedyEtaDiffCI: {
      mean: Math.round(ciGreedy.meanDiff * 10) / 10,
      lower: Math.round(ciGreedy.ci95[0] * 10) / 10,
      upper: Math.round(ciGreedy.ci95[1] * 10) / 10,
    },
  };
}
