import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import type { AppDeps } from "../../deps";
import { SimClock } from "../../platform/clock";
import type { App } from "../../platform/http";
import { closeTestDeps, createTestDeps } from "../../test/helpers";

describe("Фаза 13: виртуальные часы SimClock, DES-симуляция, профиль производительности и хаос-журнал", () => {
  let deps: AppDeps;
  let app: App;
  let clock: SimClock;

  beforeAll(async () => {
    clock = new SimClock();
    deps = await createTestDeps({ clock });
    app = await buildApp(deps);
  });

  afterAll(async () => {
    await app.close();
    await closeTestDeps(deps);
  });

  it("виртуальные часы SimClock поддерживают ускорение ×10, паузу и scaleDurationMs", async () => {
    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/dev/clock",
      payload: { mode: "sim", speed: 10, paused: false },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ mode: "sim", speed: 10, paused: false });
    expect(clock.scaleDurationMs(15_000)).toBe(1_500);

    // Пауза останавливает время
    const pause = await app.inject({
      method: "PUT",
      url: "/api/v1/dev/clock",
      payload: { paused: true },
    });
    expect(pause.statusCode).toBe(200);
    const t1 = clock.now().getTime();
    await new Promise((r) => setTimeout(r, 30));
    expect(clock.now().getTime()).toBe(t1);

    // Возвращаем системные часы
    const reset = await app.inject({
      method: "PUT",
      url: "/api/v1/dev/clock",
      payload: { mode: "system" },
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.json()).toMatchObject({ mode: "system", speed: 1, paused: false });
  });

  it("GET /api/v1/dev/perf/summary отдаёт профиль рантайма, PG, Redis и outbox", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/dev/perf/summary" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.memoryMb.rss).toBeGreaterThan(0);
    expect(body.postgres.activeConnections).toBeGreaterThanOrEqual(1);
    expect(body.redis.keysCount).toBeGreaterThanOrEqual(0);
    expect(typeof body.outbox.pending).toBe("number");
  });

  it("POST /api/v1/dev/sim/des и POST /api/v1/dev/chaos/experiments пишут отчёты в analytics.*", async () => {
    const des = await app.inject({
      method: "POST",
      url: "/api/v1/dev/sim/des",
      payload: { scenario: "stadium", seedsCount: 4, durationS: 900, baseSeed: 42 },
    });
    expect(des.statusCode).toBe(200);
    const desBody = des.json();
    expect(desBody.runId).toBeTruthy();
    expect(desBody.report.strategies.batch_hungarian.meanAssignedRate).toBeGreaterThan(0);

    const chaos = await app.inject({
      method: "POST",
      url: "/api/v1/dev/chaos/experiments",
      payload: {
        name: "redis-latency-100ms",
        hypothesis: "Задержка Redis +100 мс не нарушает инварианты диспетчеризации и баланс ledger",
        fault: { proxy: "redis", type: "latency", latencyMs: 100 },
        findings: "Автоматическая проверка инвариантов пройдена",
      },
    });
    expect(chaos.statusCode).toBe(200);
    expect(chaos.json()).toMatchObject({ outcome: "confirmed", invariantsOk: true });

    const runs = await app.inject({ method: "GET", url: "/api/v1/dev/sim/runs" });
    expect(runs.statusCode).toBe(200);
    const runsBody = runs.json();
    expect(runsBody.simRuns.length).toBeGreaterThanOrEqual(1);
    expect(runsBody.chaosRuns.length).toBeGreaterThanOrEqual(1);
  });
});
