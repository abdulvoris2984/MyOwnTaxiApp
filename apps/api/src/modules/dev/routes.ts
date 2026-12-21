import {
  AuthTokenResponse,
  DevAckDelayBody,
  DevAssignOrderBody,
  DevCacheFlushResponse,
  DevForceOpenBody,
  DevGeoInspectQuery,
  DevGeoInspectResponse,
  DevGeoProvidersResponse,
  DevJobParams,
  DevJobRunResponse,
  DevLoginAsBody,
  DevOutboxStatsResponse,
  DevProviderParams,
  DevRealtimeEmitBody,
  DevRealtimeEmitResponse,
  DevRealtimeTrimBody,
  DevRouteInspectBody,
  DevRouteInspectResponse,
  DevRoutingHealthResponse,
  DevSimulatePricingBody,
  DevSimulatePricingResponse,
  DevTableRequestBody,
  DevTableResponse,
  DevTrackingStatsResponse,
  DevUserList,
  FeatureFlag,
  FeatureFlagList,
  FeatureFlagParams,
  FeatureFlagUpdate,
  type Instance,
  InstanceList,
  OrderDto,
  OrderIdParams,
  SmsInbox,
} from "@taxi/contracts";
import { DES_SCENARIOS, type DesScenarioName, runPairedDesExperiment } from "@taxi/sim-core";
import { z } from "zod";
import type { AppDeps } from "../../deps";
import { SimClock } from "../../platform/clock";
import { INSTANCE_KEY_PREFIX } from "../../platform/heartbeat";
import type { App } from "../../platform/http";
import { newId } from "../../platform/ids";
import type { GeocodingGateway } from "../geo";
import {
  createRequireUser,
  type DriversService,
  getAuthUser,
  listUsers,
  readDevInbox,
  runIdentityJob,
  toPublicUser,
} from "../identity";
import { requestContext, setRefreshCookie } from "../identity/http-helpers";
import type { OrderService } from "../orders";
import type { PricingService } from "../pricing";
import type { RealtimeService } from "../realtime";
import type { RoutingService } from "../routing";
import type { TrackingService } from "../tracking";
import { listFlags, upsertFlag } from "./flags.repository";

/** Отладочные эндпоинты. Регистрируются только вне production (см. app.ts). */
export function registerDevRoutes(
  app: App,
  deps: AppDeps,
  services: {
    geocoding: GeocodingGateway;
    routing: RoutingService;
    pricing: PricingService;
    drivers: DriversService;
    realtime: RealtimeService;
    tracking: TrackingService;
    orders: OrderService;
  },
): void {
  const { geocoding, routing, pricing, drivers, realtime, tracking, orders } = services;
  const requireUser = createRequireUser(deps);

  app.get(
    "/api/v1/dev/flags",
    { schema: { tags: ["dev"], summary: "Список фича-флагов", response: { 200: FeatureFlagList } } },
    async () => ({ items: await listFlags(deps.sql) }),
  );

  app.put(
    "/api/v1/dev/flags/:key",
    {
      schema: {
        tags: ["dev"],
        summary: "Включить/выключить фича-флаг",
        params: FeatureFlagParams,
        body: FeatureFlagUpdate,
        response: { 200: FeatureFlag },
      },
    },
    async (request) => {
      const flag = await upsertFlag(deps.sql, request.params.key, request.body);
      request.log.info({ key: flag.key, enabled: flag.enabled }, "фича-флаг изменён");
      return flag;
    },
  );

  app.get(
    "/api/v1/dev/instances",
    { schema: { tags: ["dev"], summary: "Живые экземпляры API (heartbeat в Redis)", response: { 200: InstanceList } } },
    async () => {
      const keys: string[] = [];
      let cursor = "0";
      // SCAN, а не KEYS: KEYS блокирует Redis на время обхода всех ключей
      do {
        const [next, batch] = await deps.redis.scan(cursor, "MATCH", `${INSTANCE_KEY_PREFIX}*`, "COUNT", 100);
        cursor = next;
        keys.push(...batch);
      } while (cursor !== "0");

      const items: Instance[] = [];
      for (const key of keys) {
        const [h, ttl] = await Promise.all([deps.redis.hgetall(key), deps.redis.ttl(key)]);
        if (!h.instanceId) continue;
        items.push({
          instanceId: h.instanceId,
          version: h.version ?? "unknown",
          pid: Number(h.pid ?? 0),
          startedAt: h.startedAt ?? new Date(0).toISOString(),
          lastBeatAt: h.lastBeatAt ?? new Date(0).toISOString(),
          ttlS: ttl,
        });
      }
      return { items };
    },
  );

  // --- Фаза 4: аутентификация ---

  app.get(
    "/api/v1/dev/users",
    {
      schema: { tags: ["dev"], summary: "Пользователи для кнопок быстрого входа", response: { 200: DevUserList } },
    },
    async () => ({ items: (await listUsers(deps.sql)).map(toPublicUser) }),
  );

  app.get(
    "/api/v1/dev/sms-inbox",
    {
      schema: {
        tags: ["dev"],
        summary: "Последние 50 «SMS» (вместо настоящего провайдера)",
        response: { 200: SmsInbox },
      },
    },
    async () => ({ items: await readDevInbox(deps.redis) }),
  );

  app.post(
    "/api/v1/dev/auth/login-as",
    {
      schema: {
        tags: ["dev"],
        summary: "Быстрый вход без OTP: полноценная сессия (событие dev_login в журнале)",
        body: DevLoginAsBody,
        response: { 200: AuthTokenResponse },
      },
    },
    async (request, reply) => {
      if (!deps.auth) throw new Error("deps.auth не создан");
      const login = await deps.auth.loginAs(request.body.userId, requestContext(request, request.body.deviceName));
      setRefreshCookie(reply, deps.config, login.refreshToken, login.refreshExpiresAt, deps.clock.now());
      return login.response;
    },
  );

  app.post(
    "/api/v1/dev/jobs/:name/run",
    {
      schema: {
        tags: ["dev"],
        summary: "Запустить фоновую задачу сейчас (под той же арендой в Redis)",
        params: DevJobParams,
        response: { 200: DevJobRunResponse },
      },
    },
    async (request) => runIdentityJob(deps, drivers, request.params.name),
  );

  // --- Фаза 2: Геокодинг ---

  app.get(
    "/api/v1/dev/geo/providers",
    {
      schema: {
        tags: ["dev"],
        summary: "Состояние геокодеров, их circuit breaker'ов и метрика качества поиска (MRR)",
        response: { 200: DevGeoProvidersResponse },
      },
    },
    async () => geocoding.getProvidersStatus(),
  );

  app.post(
    "/api/v1/dev/geo/providers/:name/force-open",
    {
      schema: {
        tags: ["dev"],
        summary: "Принудительно открыть circuit breaker геокодера (тест деградации)",
        params: DevProviderParams,
        body: DevForceOpenBody.optional(),
        response: { 200: DevGeoProvidersResponse },
      },
    },
    async (request) => {
      const durationMs = request.body?.durationMs ?? 15_000;
      geocoding.forceOpenProvider(request.params.name, durationMs);
      request.log.warn({ provider: request.params.name, durationMs }, "circuit breaker геокодера открыт вручную");
      return geocoding.getProvidersStatus();
    },
  );

  app.post(
    "/api/v1/dev/geo/providers/:name/reset",
    {
      schema: {
        tags: ["dev"],
        summary: "Сбросить circuit breaker геокодера обратно в closed",
        params: DevProviderParams,
        response: { 200: DevGeoProvidersResponse },
      },
    },
    async (request) => {
      geocoding.resetProvider(request.params.name);
      return geocoding.getProvidersStatus();
    },
  );

  app.post(
    "/api/v1/dev/geo/cache/flush",
    {
      schema: {
        tags: ["dev"],
        summary: "Очистить кэш геокодинга в Redis (SCAN + UNLINK)",
        response: { 200: DevCacheFlushResponse },
      },
    },
    async () => ({ deletedKeys: await geocoding.flushCache() }),
  );

  app.get(
    "/api/v1/dev/geo/inspect",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["dev"],
        summary: "Сравнить сырой JSON провайдера и нормализованный ответ нашего шлюза",
        querystring: DevGeoInspectQuery,
        response: { 200: DevGeoInspectResponse },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return geocoding.inspectRawAndNormalized(user.id, request.query);
    },
  );

  // --- Фаза 3: Маршруты OSRM, матрица /table и симулятор цены ---

  app.get(
    "/api/v1/dev/routing/health",
    {
      schema: {
        tags: ["dev"],
        summary: "Здоровье роутера OSRM: версия графа, состояние circuit breaker и задержки p50/p95",
        response: { 200: DevRoutingHealthResponse },
      },
    },
    async () => routing.getHealth(),
  );

  app.post(
    "/api/v1/dev/routing/force-open",
    {
      schema: {
        tags: ["dev"],
        summary: "Принудительно открыть circuit breaker OSRM (тест запасной оценки approximate)",
        body: DevForceOpenBody.optional(),
        response: { 200: DevRoutingHealthResponse },
      },
    },
    async (request) => {
      routing.forceOpenBreaker(request.body?.durationMs ?? 15_000);
      return routing.getHealth();
    },
  );

  app.post(
    "/api/v1/dev/routing/reset",
    {
      schema: {
        tags: ["dev"],
        summary: "Сбросить circuit breaker OSRM в состояние closed",
        response: { 200: DevRoutingHealthResponse },
      },
    },
    async () => {
      routing.resetBreaker();
      return routing.getHealth();
    },
  );

  app.post(
    "/api/v1/dev/routing/table",
    {
      schema: {
        tags: ["dev"],
        summary: "Матрица времени подачи (/table N×M) со сравнением против N отдельных вызовов /route",
        body: DevTableRequestBody,
        response: { 200: DevTableResponse },
      },
    },
    async (request) => routing.computeTable(request.body),
  );

  app.post(
    "/api/v1/dev/routing/inspect",
    {
      schema: {
        tags: ["dev"],
        summary: "Сырой ответ OSRM, манёвры steps и сравнение числа вершин full vs simplified",
        body: DevRouteInspectBody,
        response: { 200: DevRouteInspectResponse },
      },
    },
    async (request) => {
      const eta = await pricing.resolveCurrentEtaContext();
      return routing.inspectRoute(request.body, eta);
    },
  );

  app.post(
    "/api/v1/dev/pricing/simulate",
    {
      schema: {
        tags: ["dev"],
        summary:
          "Рассчитать цену для произвольных метрик и любого момента времени (проверка часа пик и версий тарифов)",
        body: DevSimulatePricingBody,
        response: { 200: DevSimulatePricingResponse },
      },
    },
    async (request) => pricing.simulate(request.body),
  );

  // --- Реалтайм-инструменты (Фаза 5) ---

  app.post(
    "/api/v1/dev/realtime/emit",
    {
      schema: {
        tags: ["dev", "realtime"],
        summary: "Отправить тестовое WS-событие пользователю (поддерживает duplicate=true для проверки дедупликации)",
        body: DevRealtimeEmitBody,
        response: { 200: DevRealtimeEmitResponse },
      },
    },
    async (request) => {
      const env = await realtime.publishToUser(
        request.body.ns,
        request.body.userId,
        request.body.type,
        request.body.data,
        { durable: request.body.durable, duplicate: request.body.duplicate, traceId: request.id },
      );
      return { delivered: true, envelope: env, duplicated: request.body.duplicate };
    },
  );

  app.post(
    "/api/v1/dev/realtime/trim-stream",
    {
      schema: {
        tags: ["dev", "realtime"],
        summary: "Обрезать Redis Stream пользователя (проверка system.resync.required)",
        body: DevRealtimeTrimBody,
      },
    },
    async (request) => {
      await realtime.trimStreamForDev(request.body.ns, request.body.userId, request.body.maxLen);
      return { ok: true };
    },
  );

  app.post(
    "/api/v1/dev/realtime/ack-delay",
    {
      schema: {
        tags: ["dev", "realtime"],
        summary: "Задержать ack команды dev.echo на N мс (проверка таймаута и идемпотентного ретрая commandId)",
        body: DevAckDelayBody,
      },
    },
    async (request) => {
      realtime.setDevAckDelayMs(request.body.delayMs);
      return { delayMs: realtime.getDevAckDelayMs() };
    },
  );

  // --- Трекинг-инструменты (Фаза 6) ---

  app.post(
    "/api/v1/dev/tracking/sweep",
    {
      schema: {
        tags: ["dev", "tracking"],
        summary: "Немедленно запустить уборщика протухших водителей (stale / stale_timeout)",
      },
    },
    async () => tracking.sweepStaleDrivers(),
  );

  app.get(
    "/api/v1/dev/tracking/stats",
    {
      schema: {
        tags: ["dev", "tracking"],
        summary: "Живые метрики конвейера GPS (updates/s, отбраковки, Lua p95, буфер истории)",
        response: { 200: DevTrackingStatsResponse },
      },
    },
    async () => tracking.getStats(),
  );

  app.post(
    "/api/v1/dev/tracking/partitions",
    {
      schema: {
        tags: ["dev", "tracking"],
        summary: "Запустить обслуживание суточных партиций tracking.location_points",
      },
    },
    async () => tracking.maintainPartitions(),
  );

  // --- Заказы и Outbox (Фаза 7) ---

  app.post(
    "/api/v1/dev/orders/:id/assign",
    {
      schema: {
        tags: ["dev", "orders"],
        summary: "Ручное назначение водителя на заказ (до автоматической диспетчеризации в Фазе 8)",
        params: OrderIdParams,
        body: DevAssignOrderBody,
        response: { 200: z.object({ order: OrderDto }) },
      },
    },
    async (req) => ({
      order: await orders.assignDriver(req.params.id, req.body.driverId, { type: "admin", id: null }),
    }),
  );

  app.get(
    "/api/v1/dev/outbox/stats",
    {
      schema: {
        tags: ["dev", "orders"],
        summary: "Метрики transactional outbox (ожидающие, возраст старейшего, статус паузы)",
        response: { 200: DevOutboxStatsResponse },
      },
    },
    async () => orders.getOutboxStats(),
  );

  app.post(
    "/api/v1/dev/outbox/pause",
    { schema: { tags: ["dev", "orders"], summary: "Поставить ретранслятор outbox на паузу" } },
    async () => {
      orders.outbox.pause();
      return orders.getOutboxStats();
    },
  );

  app.post(
    "/api/v1/dev/outbox/resume",
    { schema: { tags: ["dev", "orders"], summary: "Снять паузу с ретранслятора outbox и доставить накопленное" } },
    async () => {
      orders.outbox.resume();
      await orders.outbox.processBatch(50);
      return orders.getOutboxStats();
    },
  );

  app.post(
    "/api/v1/dev/orders/commit-delay",
    {
      schema: {
        tags: ["dev", "orders"],
        summary: "Искусственная задержка коммита OrderService (мс) для воспроизведения гонок",
        body: z.object({ delayMs: z.number().int().min(0).max(10_000) }),
      },
    },
    async (req) => {
      orders.setDevCommitDelayMs(req.body.delayMs);
      return { delayMs: req.body.delayMs };
    },
  );

  // --- Фаза 13: Виртуальные часы, DES-симуляция, профиль производительности и хаос-журнал ---

  app.get(
    "/api/v1/dev/clock",
    { schema: { tags: ["dev", "sim"], summary: "Текущее состояние виртуальных часов (CLOCK_MODE / TIME_SCALE)" } },
    async () => {
      const state = deps.clock.getState
        ? deps.clock.getState()
        : { mode: "system" as const, speed: 1, paused: false, nowIso: deps.clock.now().toISOString() };
      return state;
    },
  );

  app.put(
    "/api/v1/dev/clock",
    {
      schema: {
        tags: ["dev", "sim"],
        summary: "Настроить виртуальные часы (mode: system|sim, speed: 1..60, paused)",
        body: z.object({
          mode: z.enum(["system", "sim"]).optional(),
          speed: z.number().min(1).max(60).optional(),
          paused: z.boolean().optional(),
          simNowIso: z.string().datetime().optional(),
        }),
      },
    },
    async (req) => {
      const state =
        deps.clock instanceof SimClock
          ? deps.clock.configure(req.body)
          : { mode: "system" as const, speed: 1, paused: false, nowIso: deps.clock.now().toISOString() };
      await deps.redis.hset("sim:clock", {
        mode: state.mode,
        speed: String(state.speed),
        paused: String(state.paused),
        nowIso: state.nowIso,
      });
      return state;
    },
  );

  app.get(
    "/api/v1/dev/perf/summary",
    {
      schema: {
        tags: ["dev", "perf"],
        summary: "Сводка производительности рантайма (event loop lag, память, PG, Redis, outbox)",
      },
    },
    async () => {
      const mem = process.memoryUsage();
      const [dbStats, outboxStats, redisInfo, redisDbSize] = await Promise.all([
        deps.sql<{ active_conns: string; orders_count: string; batches_count: string }[]>`
          SELECT
            (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::text AS active_conns,
            (SELECT count(*) FROM orders.orders)::text AS orders_count,
            (SELECT count(*) FROM dispatch.batches)::text AS batches_count
        `,
        orders.getOutboxStats(),
        deps.redis.info("memory").catch(() => ""),
        deps.redis.dbsize().catch(() => 0),
      ]);
      const usedMemMatch = redisInfo.match(/used_memory:(\d+)/);
      const dbRow = dbStats[0];
      return {
        ts: deps.clock.now().toISOString(),
        uptimeS: Math.round(process.uptime()),
        eventLoopLagP99Ms: deps.eventLoop.lagMs(),
        memoryMb: {
          rss: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
          heapUsed: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
          heapTotal: Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10,
        },
        postgres: {
          activeConnections: Number(dbRow?.active_conns ?? 0),
          ordersCount: Number(dbRow?.orders_count ?? 0),
          batchesCount: Number(dbRow?.batches_count ?? 0),
        },
        redis: {
          keysCount: redisDbSize,
          usedMemoryBytes: usedMemMatch ? Number(usedMemMatch[1]) : 0,
        },
        outbox: outboxStats,
      };
    },
  );

  app.post(
    "/api/v1/dev/sim/des",
    {
      schema: {
        tags: ["dev", "sim"],
        summary:
          "Запустить парный DES-эксперимент (sequential vs greedy vs hungarian) и сохранить в analytics.sim_runs",
        body: z.object({
          scenario: z.enum(["normal", "rush_hour", "stadium", "rainy_friday", "osrm_outage"]).default("stadium"),
          seedsCount: z.number().int().min(2).max(30).default(6),
          durationS: z.number().int().min(300).max(3600).default(1200),
          baseSeed: z.number().int().min(1).default(100),
        }),
      },
    },
    async (req) => {
      const seeds = Array.from({ length: req.body.seedsCount }, (_, i) => req.body.baseSeed + i);
      const t0 = performance.now();
      const report = runPairedDesExperiment(req.body.scenario as DesScenarioName, seeds, req.body.durationS);
      const tookMs = Math.round(performance.now() - t0);
      const runId = newId();
      await deps.sql`
        INSERT INTO analytics.sim_runs (id, scenario, seed, speed, sim_duration_s, metrics, created_at)
        VALUES (${runId}, ${req.body.scenario}, ${req.body.baseSeed}, 0, ${req.body.durationS}, ${deps.sql.json(
          report as unknown as Record<string, never>,
        )}, ${deps.clock.now()})
      `;
      return {
        runId,
        tookMs,
        scenarioTitle: DES_SCENARIOS[req.body.scenario].title,
        report,
      };
    },
  );

  app.get(
    "/api/v1/dev/sim/runs",
    { schema: { tags: ["dev", "sim"], summary: "История DES-прогонов, нагрузочных тестов и хаос-экспериментов" } },
    async () => {
      const [simRuns, loadRuns, chaosRuns] = await Promise.all([
        deps.sql`SELECT id, scenario, seed, sim_duration_s, metrics, created_at FROM analytics.sim_runs ORDER BY created_at DESC LIMIT 15`,
        deps.sql`SELECT id, scenario, kind, duration_s, thresholds_passed, results, started_at FROM analytics.load_test_runs ORDER BY started_at DESC LIMIT 15`,
        deps.sql`SELECT id, name, hypothesis, invariants_ok, outcome, findings, started_at FROM analytics.chaos_experiments ORDER BY started_at DESC LIMIT 15`,
      ]);
      return { simRuns, loadRuns, chaosRuns };
    },
  );

  app.post(
    "/api/v1/dev/chaos/experiments",
    {
      schema: {
        tags: ["dev", "chaos"],
        summary: "Зафиксировать хаос-эксперимент и автоматически проверить инварианты диспетчера и ledger",
        body: z.object({
          name: z.string().min(2).max(120),
          hypothesis: z.string().min(4).max(500),
          fault: z.record(z.string(), z.unknown()).default({}),
          findings: z.string().max(1000).optional(),
        }),
      },
    },
    async (req) => {
      const startedAt = deps.clock.now();
      const [inv, ledger] = await Promise.all([
        deps.dispatch ? deps.dispatch.checkInvariants() : Promise.resolve({ ok: true, violations: [] }),
        deps.payments ? deps.payments.getTrialBalance() : Promise.resolve({ balanced: true, totalBalanceMinor: "0" }),
      ]);
      const invariantsOk = inv.ok && ledger.balanced;
      const outcome = invariantsOk ? "confirmed" : "refuted";
      const id = newId();
      const observed = {
        dispatchInvariantsOk: inv.ok,
        dispatchViolations: inv.violations,
        ledgerBalanced: ledger.balanced,
      };
      await deps.sql`
        INSERT INTO analytics.chaos_experiments
          (id, name, hypothesis, fault, started_at, ended_at, observed, invariants_ok, outcome, findings)
        VALUES (
          ${id}, ${req.body.name}, ${req.body.hypothesis},
          ${deps.sql.json(req.body.fault as Record<string, never>)},
          ${startedAt}, ${deps.clock.now()},
          ${deps.sql.json(observed as unknown as Record<string, never>)},
          ${invariantsOk}, ${outcome}, ${req.body.findings ?? null}
        )
      `;
      return { id, outcome, invariantsOk, observed };
    },
  );
}
