import type { ApproachMode, GeocodingLang, GeocodingProviderName, LatLon, ProviderStatus } from "@taxi/contracts";
import { useState } from "react";
import {
  useDevGeoInspect,
  useDevGeoProviders,
  useDevRouteInspect,
  useDevRoutingHealth,
  useDevRoutingTable,
  useDevSimulatePricing,
  useFlushGeoCache,
  useForceOpenGeoProvider,
  useForceOpenOsrm,
  useResetGeoProvider,
  useResetOsrm,
  useUpdateFlag,
} from "../api/hooks";
import { HighlightedText } from "../components/HighlightedText";
import { RoleLayout } from "../components/RoleLayout";
import { formatDistanceKm, formatDurationEta, formatMoneyMinor } from "../lib/money";
import { useToasts } from "../stores/toasts";
import { DevAuthTab } from "./dev/DevAuthTab";
import { DevDispatchTab } from "./dev/DevDispatchTab";
import { DevFinanceTab } from "./dev/DevFinanceTab";
import { DevOrdersTab } from "./dev/DevOrdersTab";
import { DevPerfTab } from "./dev/DevPerfTab";
import { DevRealtimeTab } from "./dev/DevRealtimeTab";
import { DevSecurityTab } from "./dev/DevSecurityTab";
import { DevSurgeTab } from "./dev/DevSurgeTab";

type DevTab =
  | "security"
  | "perf"
  | "surge"
  | "finance"
  | "dispatch"
  | "orders"
  | "realtime"
  | "auth"
  | "geo"
  | "routing"
  | "pricing";

const BIAS_PRESETS = [
  { label: "Ташкент · Сквер Амира Темура", lat: 41.3111, lon: 69.2797 },
  { label: "Ташкент · Базар Чорсу", lat: 41.3266, lon: 69.2367 },
  { label: "Самарканд · Регистан (проверка bias)", lat: 39.6542, lon: 66.9597 },
];

const ROUTE_PRESETS: { label: string; pickup: LatLon; dropoff: LatLon }[] = [
  {
    label: "Сквер Амира Темура → Базар Чорсу (кольцо и односторонние)",
    pickup: { lat: 41.3111, lon: 69.2797 },
    dropoff: { lat: 41.3266, lon: 69.2367 },
  },
  {
    label: "Сквер Амира Темура → Аэропорт Ташкент (доплата зоны)",
    pickup: { lat: 41.3111, lon: 69.2797 },
    dropoff: { lat: 41.2579, lon: 69.2812 },
  },
  {
    label: "Проспект Навои (противоположная сторона улицы — тест curb)",
    pickup: { lat: 41.3212, lon: 69.2548 },
    dropoff: { lat: 41.3198, lon: 69.2715 },
  },
];

const TIME_PRESETS = [
  { label: "Будни 09:00 Ташкент (Утренний час пик ×1.35)", iso: "2026-12-15T04:00:00.000Z" },
  { label: "Будни 18:00 Ташкент (Вечерний час пик ×1.40)", iso: "2026-12-15T13:00:00.000Z" },
  { label: "Будни 13:00 Ташкент (Обычный трафик ×1.00)", iso: "2026-12-15T08:00:00.000Z" },
  { label: "Ночь 23:30 Ташкент (Свободные дороги ×0.90)", iso: "2026-12-15T18:30:00.000Z" },
  { label: "После полуночи 02:15 Ташкент (Интервал через полночь ×0.90)", iso: "2026-12-15T21:15:00.000Z" },
  { label: "Суббота 14:00 Ташкент (Выходной день ×1.15)", iso: "2026-12-19T09:00:00.000Z" },
];

function stateDotClass(state: ProviderStatus["state"], enabled: boolean): string {
  if (!enabled) return "";
  if (state === "closed") return "dot--ok";
  if (state === "half-open") return "dot--warn";
  return "dot--bad";
}

function ProviderBreakerCard({
  name,
  title,
  info,
  isPrimary,
  onMakePrimary,
  onForceOpen,
  onReset,
}: {
  name: GeocodingProviderName;
  title: string;
  info: ProviderStatus;
  isPrimary: boolean;
  onMakePrimary: () => void;
  onForceOpen: () => void;
  onReset: () => void;
}) {
  return (
    <div className="card list">
      <div className="row">
        <div className="card__head">
          <span className={`dot ${stateDotClass(info.state, info.enabled)}`} aria-hidden />
          {title}
          {isPrimary && <span className="pill-badge">основной</span>}
        </div>
        <code className="mono">{info.enabled ? info.state : "disabled"}</code>
      </div>

      <div className="muted mono">{info.baseUrl ?? "URL не задан в .env"}</div>
      <div className="muted">
        ошибок подряд: <strong>{info.failures}</strong> · медиана p50:{" "}
        <strong>{info.p50Ms !== null ? `${info.p50Ms} мс` : "—"}</strong>
      </div>
      {info.lastError && <div className="muted">последняя ошибка: {info.lastError}</div>}
      {info.openedUntil && (
        <div className="muted mono">открыт до: {new Date(info.openedUntil).toLocaleTimeString("ru-RU")}</div>
      )}

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: "var(--space-1)" }}>
        {info.state === "closed" ? (
          <button type="button" className="btn" onClick={onForceOpen}>
            Сломать {name === "photon" ? "Photon" : "Nominatim"} (20 с)
          </button>
        ) : (
          <button type="button" className="btn btn--accent" onClick={onReset}>
            Восстановить (closed)
          </button>
        )}
        {!isPrimary && info.enabled && (
          <button type="button" className="btn" onClick={onMakePrimary}>
            Сделать основным
          </button>
        )}
      </div>
    </div>
  );
}

function GeocoderTab() {
  const status = useDevGeoProviders();
  const forceOpen = useForceOpenGeoProvider();
  const resetBreaker = useResetGeoProvider();
  const flushCache = useFlushGeoCache();
  const updateFlag = useUpdateFlag();
  const inspect = useDevGeoInspect();
  const pushToast = useToasts((s) => s.push);

  const [query, setQuery] = useState("Амира Темура 4");
  const [provider, setProvider] = useState<GeocodingProviderName>("photon");
  const [lang, setLang] = useState<GeocodingLang>("ru");
  const [biasIndex, setBiasIndex] = useState(0);

  const activePrimary = status.data?.activePrimary ?? "photon";
  const selectedBias = BIAS_PRESETS[biasIndex] ?? BIAS_PRESETS[0];

  function switchPrimary(next: GeocodingProviderName) {
    updateFlag.mutate({
      key: "geo.primary_provider",
      enabled: true,
      payload: { provider: next },
      description: "Основной провайдер геокодинга: photon или nominatim (Фаза 2)",
    });
  }

  async function handleFlushCache() {
    const res = await flushCache.mutateAsync();
    pushToast({ kind: "info", title: `Кэш геокодинга очищен (удалено ключей: ${res.deletedKeys})` });
  }

  function handleInspect(e: React.FormEvent) {
    e.preventDefault();
    if (query.trim().length < 2) return;
    inspect.mutate({
      provider,
      q: query.trim(),
      lat: selectedBias?.lat,
      lon: selectedBias?.lon,
      lang,
    });
  }

  const quality = status.data?.searchQuality;
  const norm = inspect.data?.normalized;

  return (
    <>
      <div className="row" style={{ flexWrap: "wrap", marginTop: "var(--space-3)" }}>
        <div className="muted">Проверка кэша H3, circuit breaker, деградации и антикоррупционного маппинга</div>
        <button type="button" className="btn" disabled={flushCache.isPending} onClick={handleFlushCache}>
          🗑 Очистить кэш Redis (geo:*)
        </button>
      </div>

      <h3 className="section-title">Провайдеры, Circuit Breaker и качество поиска (MRR)</h3>
      <div className="grid">
        {status.data ? (
          <>
            <ProviderBreakerCard
              name="photon"
              title="Photon 1.3 (Узбекистан)"
              info={status.data.photon}
              isPrimary={activePrimary === "photon"}
              onMakePrimary={() => switchPrimary("photon")}
              onForceOpen={() => forceOpen.mutate({ name: "photon", durationMs: 20_000 })}
              onReset={() => resetBreaker.mutate("photon")}
            />
            <ProviderBreakerCard
              name="nominatim"
              title="Nominatim (резерв)"
              info={status.data.nominatim}
              isPrimary={activePrimary === "nominatim"}
              onMakePrimary={() => switchPrimary("nominatim")}
              onForceOpen={() => forceOpen.mutate({ name: "nominatim", durationMs: 20_000 })}
              onReset={() => resetBreaker.mutate("nominatim")}
            />
          </>
        ) : (
          <div className="card muted">Загружаю статус провайдеров…</div>
        )}

        <div className="card list">
          <div className="card__head">Качество поиска (geo.search_feedback)</div>
          <div className="muted">
            MRR (Mean Reciprocal Rank):{" "}
            <strong className="mono">{quality?.mrr !== null && quality?.mrr !== undefined ? quality.mrr : "—"}</strong>
          </div>
          <div className="muted">
            сессий поиска: <strong>{quality?.totalSessions ?? 0}</strong>
          </div>
          <div className="muted">
            ушли без выбора: <strong>{quality ? `${Math.round(quality.abandonedRate * 100)}%` : "0%"}</strong>
          </div>
        </div>
      </div>

      <h3 className="section-title">Инспектор: сырой JSON провайдера ↔ нормализованный ответ шлюза</h3>
      <form className="card list" onSubmit={handleInspect}>
        <div className="inspector-controls">
          <input
            className="input"
            placeholder="Поисковый запрос (например, Амира Темура 4)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="input"
            value={biasIndex}
            onChange={(e) => setBiasIndex(Number(e.target.value))}
            aria-label="Точка смещения (location bias)"
          >
            {BIAS_PRESETS.map((b, idx) => (
              <option key={b.label} value={idx}>
                Bias: {b.label}
              </option>
            ))}
          </select>
          <select
            className="input"
            style={{ maxWidth: 160 }}
            value={provider}
            onChange={(e) => setProvider(e.target.value as GeocodingProviderName)}
            aria-label="Провайдер для сырого ответа"
          >
            <option value="photon">Сырой: Photon</option>
            <option value="nominatim">Сырой: Nominatim</option>
          </select>
          <select
            className="input"
            style={{ maxWidth: 120 }}
            value={lang}
            onChange={(e) => setLang(e.target.value as GeocodingLang)}
            aria-label="Язык ответа"
          >
            <option value="ru">lang: ru</option>
            <option value="uz">lang: uz</option>
            <option value="en">lang: en</option>
            <option value="default">default</option>
          </select>
          <button type="submit" className="btn btn--accent" disabled={inspect.isPending || query.trim().length < 2}>
            {inspect.isPending ? "Запрос…" : "Сравнить"}
          </button>
        </div>

        {norm && (
          <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-start", gap: 8 }}>
            <span className="pill-badge">provider: {norm.provider}</span>
            <span className={`pill-badge ${norm.cached ? "pill-badge--ok" : ""}`}>cached: {String(norm.cached)}</span>
            <span className={`pill-badge ${norm.degraded ? "pill-badge--danger" : ""}`}>
              degraded: {String(norm.degraded)}
            </span>
            <span className="pill-badge mono">tookMs: {norm.tookMs} мс</span>
            <span className="pill-badge mono">items: {norm.items.length}</span>
          </div>
        )}
      </form>

      {inspect.data && (
        <div className="inspector-grid" style={{ marginTop: "var(--space-3)" }}>
          <div className="card list">
            <div className="row">
              <strong>1. Сырой ответ ({inspect.data.provider})</strong>
              <span className="muted mono">{inspect.data.rawTookMs} мс</span>
            </div>
            {inspect.data.rawError ? (
              <div className="alert alert--danger">{inspect.data.rawError}</div>
            ) : (
              <pre className="json-pre mono">{JSON.stringify(inspect.data.raw, null, 2)}</pre>
            )}
          </div>

          <div className="card list">
            <div className="row">
              <strong>2. Наш шлюз (/api/v1/geo/autocomplete)</strong>
              {norm && <span className="muted mono">{norm.tookMs} мс</span>}
            </div>
            {inspect.data.normalizedError && <div className="alert alert--danger">{inspect.data.normalizedError}</div>}
            {norm && (
              <>
                <div className="list">
                  {norm.items.map((item) => (
                    <div key={item.id} className="inspector-item">
                      <div>
                        <strong>
                          <HighlightedText text={item.title} ranges={item.highlight} />
                        </strong>
                        {item.subtitle && <div className="muted">{item.subtitle}</div>}
                      </div>
                      <div style={{ textAlign: "right" }}>
                        <span className={`pill-badge ${item.inServiceArea ? "pill-badge--ok" : "pill-badge--danger"}`}>
                          {item.inServiceArea ? "в зоне tas" : "вне зоны"}
                        </span>
                        <div className="muted mono" style={{ fontSize: 11 }}>
                          {item.category} · {item.distanceM ?? "—"} м
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
                <pre className="json-pre mono">{JSON.stringify(norm, null, 2)}</pre>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/** Генерирует N детерминированных точек «водителей» вокруг центра Ташкента для песочницы матрицы /table. */
function generateTashkentDrivers(count: number): LatLon[] {
  const out: LatLon[] = [];
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const radiusDeg = 0.012 + (i % 5) * 0.008;
    out.push({
      lat: Math.round((41.3111 + Math.sin(angle) * radiusDeg) * 1e6) / 1e6,
      lon: Math.round((69.2797 + Math.cos(angle) * radiusDeg * 1.25) * 1e6) / 1e6,
    });
  }
  return out;
}

function RoutingAndMatrixTab() {
  const health = useDevRoutingHealth();
  const forceOpenOsrm = useForceOpenOsrm();
  const resetOsrm = useResetOsrm();
  const inspectRoute = useDevRouteInspect();
  const runTable = useDevRoutingTable();

  const [pickup, setPickup] = useState<LatLon>(ROUTE_PRESETS[0]?.pickup ?? { lat: 41.3111, lon: 69.2797 });
  const [dropoff, setDropoff] = useState<LatLon>(ROUTE_PRESETS[0]?.dropoff ?? { lat: 41.3266, lon: 69.2367 });
  const [approach, setApproach] = useState<ApproachMode>("curb");
  const [alternatives, setAlternatives] = useState(true);
  const [driverCount, setDriverCount] = useState(20);

  function applyPreset(idx: number) {
    const p = ROUTE_PRESETS[idx];
    if (!p) return;
    setPickup(p.pickup);
    setDropoff(p.dropoff);
  }

  function swapAB() {
    setPickup(dropoff);
    setDropoff(pickup);
  }

  function handleInspectRoute(e: React.FormEvent) {
    e.preventDefault();
    inspectRoute.mutate({ pickup, dropoff, approach, alternatives });
  }

  function handleRunMatrix() {
    const drivers = generateTashkentDrivers(driverCount);
    runTable.mutate({
      sources: drivers,
      destinations: [{ lat: 41.3111, lon: 69.2797 }],
      compareWithIndividualRoutes: true,
    });
  }

  const h = health.data;
  const rData = inspectRoute.data;
  const primaryRoute = rData?.normalized.routes[0];
  const mData = runTable.data;

  return (
    <>
      <h3 className="section-title">Роутер OSRM 6.0 (алгоритм MLD, Ташкент)</h3>
      <div className="card list">
        {h ? (
          <div className="row" style={{ flexWrap: "wrap" }}>
            <div>
              <div className="card__head">
                <span className={`dot ${stateDotClass(h.state, true)}`} aria-hidden />
                OSRM · версия графа <code className="mono">{h.graphVersion}</code> ·{" "}
                <code className="mono">{h.state}</code>
              </div>
              <div className="muted mono">
                {h.baseUrl} · p50: {h.p50Ms !== null ? `${h.p50Ms} мс` : "—"} · p95:{" "}
                {h.p95Ms !== null ? `${h.p95Ms} мс` : "—"} · ошибок: {h.failures}
              </div>
              {h.lastError && <div className="muted">последняя ошибка: {h.lastError}</div>}
            </div>
            <div>
              {h.state === "closed" ? (
                <button type="button" className="btn" onClick={() => forceOpenOsrm.mutate(20_000)}>
                  Сломать OSRM (20 с — тест approximate)
                </button>
              ) : (
                <button type="button" className="btn btn--accent" onClick={() => resetOsrm.mutate()}>
                  Восстановить OSRM (closed)
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="muted">Проверяю OSRM…</div>
        )}
      </div>

      <h3 className="section-title">Инспектор маршрута: full vs simplified, curb vs unrestricted, манёвры steps</h3>
      <form className="card list" onSubmit={handleInspectRoute}>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {ROUTE_PRESETS.map((p, idx) => (
            <button key={p.label} type="button" className="btn" onClick={() => applyPreset(idx)}>
              {p.label}
            </button>
          ))}
          <button type="button" className="btn" onClick={swapAB} title="Сравнить A→B и B→A на односторонних улицах">
            ⇅ Поменять A ↔ B
          </button>
        </div>

        <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-start" }}>
          <span className="mono muted">
            A: {pickup.lat.toFixed(4)}, {pickup.lon.toFixed(4)} → B: {dropoff.lat.toFixed(4)}, {dropoff.lon.toFixed(4)}
          </span>
          <select
            className="input"
            style={{ maxWidth: 220 }}
            value={approach}
            onChange={(e) => setApproach(e.target.value as ApproachMode)}
            aria-label="Сторона подъезда (approaches)"
          >
            <option value="curb">approaches = curb (у бордюра)</option>
            <option value="unrestricted">approaches = unrestricted</option>
          </select>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={alternatives} onChange={(e) => setAlternatives(e.target.checked)} />
            alternatives=2
          </label>
          <button type="submit" className="btn btn--accent" disabled={inspectRoute.isPending}>
            {inspectRoute.isPending ? "Строю…" : "Построить и разобрать"}
          </button>
        </div>

        {rData && primaryRoute && (
          <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-start", gap: 8 }}>
            <span className="pill-badge pill-badge--ok">
              {formatDistanceKm(primaryRoute.distanceM)} · free-flow {formatDurationEta(primaryRoute.durationS)} · ETA{" "}
              {formatDurationEta(primaryRoute.etaS)} (×{primaryRoute.etaFactor})
            </span>
            <span className="pill-badge mono">вершин full: {rData.fullVertexCount}</span>
            <span className="pill-badge mono">вершин simplified: {rData.simplifiedVertexCount}</span>
            <span className="pill-badge mono">
              привязка A: {rData.normalized.snapped.pickup.distanceM} м · B:{" "}
              {rData.normalized.snapped.dropoff.distanceM} м
            </span>
            <span className="pill-badge mono">маршрутов: {rData.normalized.routes.length}</span>
          </div>
        )}
      </form>

      {rData && primaryRoute && (
        <div className="inspector-grid" style={{ marginTop: "var(--space-3)" }}>
          <div className="card list">
            <strong>Манёвры основного маршрута ({primaryRoute.steps?.length ?? 0} шагов)</strong>
            <div className="list" style={{ maxHeight: 360, overflowY: "auto" }}>
              {(primaryRoute.steps ?? [])
                .map((s, i) => ({ ...s, stepNo: i + 1 }))
                .map((s) => (
                  <div key={`step-${s.stepNo}-${s.maneuverType}`} className="inspector-item">
                    <span>
                      <strong>{s.stepNo}.</strong> {s.instruction}
                    </span>
                    <span className="mono muted">
                      {s.distanceM} м · {s.durationS} с
                    </span>
                  </div>
                ))}
            </div>
          </div>
          <div className="card list">
            <strong>Сырой JSON ответа OSRM (/route/v1/driving)</strong>
            <pre className="json-pre mono">{JSON.stringify(rData.rawOsrm, null, 2)}</pre>
          </div>
        </div>
      )}

      <h3 className="section-title">Песочница матрицы времени (/table против N отдельных /route)</h3>
      <div className="card list">
        <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-start" }}>
          <span>Кандидатов-водителей вокруг сквера Амира Темура:</span>
          {[5, 10, 20].map((n) => (
            <button
              key={n}
              type="button"
              className={`btn ${driverCount === n ? "btn--accent" : ""}`}
              onClick={() => setDriverCount(n)}
            >
              {n} водителей × 1 пассажир
            </button>
          ))}
          <button type="button" className="btn btn--accent" disabled={runTable.isPending} onClick={handleRunMatrix}>
            {runTable.isPending ? "Считаю матрицу…" : "Замерить /table vs N×/route"}
          </button>
        </div>

        {mData && (
          <>
            <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-start", gap: 10 }}>
              <span className="pill-badge pill-badge--ok mono">1 вызов /table: {mData.tableTookMs} мс</span>
              {mData.individualRoutesTookMs !== null && (
                <span className="pill-badge mono">
                  {mData.durationsS.length} вызовов /route: {mData.individualRoutesTookMs} мс (медленнее в{" "}
                  {(mData.individualRoutesTookMs / Math.max(1, mData.tableTookMs)).toFixed(1)}× раза)
                </span>
              )}
            </div>

            <div className="matrix-grid">
              {mData.durationsS
                .map((row, i) => ({
                  driverNo: i + 1,
                  durS: row[0] ?? null,
                  distM: mData.distancesM[i]?.[0] ?? null,
                  routeDurS: mData.individualDurationsS?.[i] ?? null,
                }))
                .map((cell) => {
                  const heat =
                    cell.durS === null ? "bad" : cell.durS <= 240 ? "fast" : cell.durS <= 480 ? "mid" : "slow";
                  return (
                    <div key={`drv-${cell.driverNo}`} className={`matrix-cell matrix-cell--${heat}`}>
                      <strong>Водитель #{cell.driverNo}</strong>
                      <div className="mono">
                        {cell.durS !== null ? `${cell.durS} с (~${Math.round(cell.durS / 60)} мин)` : "нет пути"}
                      </div>
                      <div className="muted mono" style={{ fontSize: 11 }}>
                        {cell.distM !== null ? formatDistanceKm(cell.distM) : "—"}
                        {cell.routeDurS !== null && cell.durS !== null
                          ? ` · Δroute ${Math.abs(cell.durS - cell.routeDurS)} с`
                          : ""}
                      </div>
                    </div>
                  );
                })}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function PricingSimulatorTab() {
  const simulate = useDevSimulatePricing();
  const [distanceM, setDistanceM] = useState(8_400);
  const [durationS, setDurationS] = useState(900);
  const [timePresetIdx, setTimePresetIdx] = useState(0);
  const [airportDropoff, setAirportDropoff] = useState(false);
  const [suburban, setSuburban] = useState(false);

  function handleSimulate(e: React.FormEvent) {
    e.preventDefault();
    const preset = TIME_PRESETS[timePresetIdx] ?? TIME_PRESETS[0];
    simulate.mutate({
      distanceM,
      durationS,
      at: preset?.iso ?? new Date().toISOString(),
      pickup: { lat: 41.3111, lon: 69.2797 },
      dropoff: airportDropoff ? { lat: 41.2579, lon: 69.2812 } : { lat: 41.3266, lon: 69.2367 },
      dropoffOutsideServiceArea: suburban,
    });
  }

  const res = simulate.data;

  return (
    <>
      <h3 className="section-title">Симулятор тарифов и часов пик (Asia/Tashkent, тийины → сумы)</h3>
      <form className="card list" onSubmit={handleSimulate}>
        <div className="grid">
          <label className="list" style={{ gap: 4 }}>
            <span className="muted">Момент времени (проверка часа пик и ночи через полночь)</span>
            <select className="input" value={timePresetIdx} onChange={(e) => setTimePresetIdx(Number(e.target.value))}>
              {TIME_PRESETS.map((t, idx) => (
                <option key={t.iso} value={idx}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>

          <label className="list" style={{ gap: 4 }}>
            <span className="muted">Дистанция маршрута, метры</span>
            <input
              type="number"
              className="input"
              min={100}
              max={150000}
              step={100}
              value={distanceM}
              onChange={(e) => setDistanceM(Number(e.target.value))}
            />
          </label>

          <label className="list" style={{ gap: 4 }}>
            <span className="muted">Свободное время OSRM (free-flow), секунды</span>
            <input
              type="number"
              className="input"
              min={60}
              max={14400}
              step={30}
              value={durationS}
              onChange={(e) => setDurationS(Number(e.target.value))}
            />
          </label>
        </div>

        <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-start", gap: 16 }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={airportDropoff} onChange={(e) => setAirportDropoff(e.target.checked)} />
            Назначение в Аэропорт Ташкент (+5 000 сум)
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={suburban} onChange={(e) => setSuburban(e.target.checked)} />
            Выезд за границу зоны города (+25% к пробегу)
          </label>
          <button type="submit" className="btn btn--accent" disabled={simulate.isPending}>
            {simulate.isPending ? "Считаю…" : "Рассчитать тарифы"}
          </button>
        </div>
      </form>

      {res && (
        <div className="list" style={{ marginTop: "var(--space-3)" }}>
          <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-start", gap: 8 }}>
            <span className="pill-badge mono">
              локальное время ({res.timezone}): {res.localTime}
            </span>
            <span className="pill-badge pill-badge--ok mono">
              etaFactor: ×{res.etaFactor} {res.etaLabel ? `(${res.etaLabel})` : "(обычный)"}
            </span>
            <span className="pill-badge mono">
              итоговый ETA: {res.etaS} с (~{formatDurationEta(res.etaS)})
            </span>
          </div>

          <div className="grid">
            {res.options.map((opt) => (
              <div key={opt.vehicleClass} className="card list">
                <div className="row">
                  <strong>
                    {opt.title} <span className="muted mono">(v{opt.tariffVersion})</span>
                  </strong>
                  <strong className="mono">{formatMoneyMinor(opt.priceMinor, opt.currency)}</strong>
                </div>
                <div className="breakdown-table">
                  {opt.breakdown.lines.map((l) => (
                    <div key={`${l.code}-${l.label}`} className="breakdown-row">
                      <span className="muted">{l.label}</span>
                      <span className="mono">{formatMoneyMinor(l.amountMinor, opt.currency, { signed: true })}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

export function DevScreen() {
  const [tab, setTab] = useState<DevTab>("surge");

  return (
    <RoleLayout screen="dev">
      <div className="row" style={{ flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0 }}>Инженерная Dev-панель</h2>
          <div className="muted">
            Surge (Фаза 11), Финансы и Ledger (Фаза 10), Диспетчеризация (Фаза 8), Заказы (Фаза 7), Реалтайм WS (Фаза 5)
          </div>
        </div>
      </div>

      <div className="dev-tabs" role="tablist" aria-label="Разделы Dev-панели">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "security"}
          className={`btn ${tab === "security" ? "btn--accent" : ""}`}
          onClick={() => setTab("security")}
        >
          🛡 Безопасность и Метрики (Фаза 14)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "perf"}
          className={`btn ${tab === "perf" ? "btn--accent" : ""}`}
          onClick={() => setTab("perf")}
        >
          📊 Симуляция и Профиль (Фаза 13)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "surge"}
          className={`btn ${tab === "surge" ? "btn--accent" : ""}`}
          onClick={() => setTab("surge")}
        >
          ⚡ Surge и Спрос (Фаза 11)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "finance"}
          className={`btn ${tab === "finance" ? "btn--accent" : ""}`}
          onClick={() => setTab("finance")}
        >
          💳 Финансы и Ledger (Фаза 10)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "dispatch"}
          className={`btn ${tab === "dispatch" ? "btn--accent" : ""}`}
          onClick={() => setTab("dispatch")}
        >
          🎯 Диспетчеризация и Хаос (Фаза 8)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "orders"}
          className={`btn ${tab === "orders" ? "btn--accent" : ""}`}
          onClick={() => setTab("orders")}
        >
          📦 Заказы и Outbox (Фаза 7)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "realtime"}
          className={`btn ${tab === "realtime" ? "btn--accent" : ""}`}
          onClick={() => setTab("realtime")}
        >
          ⚡ Реалтайм WS и Socket.IO (Фаза 5)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "auth"}
          className={`btn ${tab === "auth" ? "btn--accent" : ""}`}
          onClick={() => setTab("auth")}
        >
          🔐 Вход, токены и SMS (Фаза 4)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "routing"}
          className={`btn ${tab === "routing" ? "btn--accent" : ""}`}
          onClick={() => setTab("routing")}
        >
          🛣 Маршруты OSRM и Матрица /table (Фаза 3)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "pricing"}
          className={`btn ${tab === "pricing" ? "btn--accent" : ""}`}
          onClick={() => setTab("pricing")}
        >
          💰 Симулятор цены и Час пик (Фаза 3)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "geo"}
          className={`btn ${tab === "geo" ? "btn--accent" : ""}`}
          onClick={() => setTab("geo")}
        >
          🔎 Геокодер Photon (Фаза 2)
        </button>
      </div>

      {tab === "security" && <DevSecurityTab />}
      {tab === "perf" && <DevPerfTab />}
      {tab === "surge" && <DevSurgeTab />}
      {tab === "finance" && <DevFinanceTab />}
      {tab === "dispatch" && <DevDispatchTab />}
      {tab === "orders" && <DevOrdersTab />}
      {tab === "realtime" && <DevRealtimeTab />}
      {tab === "auth" && <DevAuthTab />}
      {tab === "routing" && <RoutingAndMatrixTab />}
      {tab === "pricing" && <PricingSimulatorTab />}
      {tab === "geo" && <GeocoderTab />}
    </RoleLayout>
  );
}
