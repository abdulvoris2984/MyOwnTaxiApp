import type { GeocodingLang, GeocodingProviderName, ProviderStatus } from "@taxi/contracts";
import { useState } from "react";
import {
  useDevGeoInspect,
  useDevGeoProviders,
  useFlushGeoCache,
  useForceOpenGeoProvider,
  useResetGeoProvider,
  useUpdateFlag,
} from "../api/hooks";
import { DevUserSelect } from "../components/DevUserSelect";
import { HighlightedText } from "../components/HighlightedText";
import { RoleLayout } from "../components/RoleLayout";
import { useToasts } from "../stores/toasts";

const BIAS_PRESETS = [
  { label: "Ташкент · Сквер Амира Темура", lat: 41.3111, lon: 69.2797 },
  { label: "Ташкент · Базар Чорсу", lat: 41.3266, lon: 69.2367 },
  { label: "Самарканд · Регистан (проверка bias)", lat: 39.6542, lon: 66.9597 },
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

/**
 * Dev-панель Фазы 2 («Геокодер»):
 * - состояние circuit breaker'ов Photon / Nominatim, кнопки force-open и reset;
 * - переключатель основного провайдера (флаг geo.primary_provider) и сброс кэша geo:* (SCAN + UNLINK);
 * - метрика качества поиска MRR по таблице geo.search_feedback;
 * - сравнение бок-о-бок: слева сырой JSON геокодера, справа нормализованный ответ нашего шлюза.
 */
export function DevScreen() {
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
    <RoleLayout screen="dev">
      <div className="row" style={{ flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0 }}>Геокодер и устойчивость шлюза (Фаза 2)</h2>
          <div className="muted">
            Проверка кэша H3, circuit breaker, деградации и антикоррупционного маппинга ответов
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <DevUserSelect />
          <button type="button" className="btn" disabled={flushCache.isPending} onClick={handleFlushCache}>
            🗑 Очистить кэш Redis (geo:*)
          </button>
        </div>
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
            placeholder="Поисковый запрос (например, Амира Темура 4 или Навои)"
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
    </RoleLayout>
  );
}
