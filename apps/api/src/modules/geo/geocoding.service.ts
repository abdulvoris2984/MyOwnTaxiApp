import { createHash } from "node:crypto";
import {
  type AutocompleteQuery,
  type AutocompleteResponse,
  type DevGeoInspectQuery,
  type DevGeoInspectResponse,
  type DevGeoProvidersResponse,
  GeocodingProviderName,
  type LatLon,
  type PlaceProvider,
  type ResolvedPlace,
  type ResolvePlaceBody,
  type ReverseQuery,
  type ReverseResponse,
} from "@taxi/contracts";
import {
  distanceMeters,
  H3_AUTOCOMPLETE_BIAS_RES,
  H3_REVERSE_PIN_RES,
  isPointInMultiPolygon,
  pointToH3Cell,
} from "@taxi/geo";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { consumeTokenBucket } from "../../platform/rate-limit/token-bucket";
import { CircuitBreaker, CircuitOpenError } from "../../platform/resilience/circuit-breaker";
import { SingleFlight } from "../../platform/resilience/single-flight";
import { getFlag } from "../dev";
import {
  findCanonicalPlace,
  getSearchQualityStats,
  listRecentPlaces,
  listSavedPlaces,
  upsertCanonicalPlace,
} from "./places.repository";
import { NominatimProvider } from "./providers/nominatim.provider";
import { PhotonProvider } from "./providers/photon.provider";
import { type GeocodingProvider, type ProviderCandidate, roundLatLon } from "./providers/types";
import { deduplicateCandidates, rerankAutocomplete } from "./ranking";
import { getServiceAreas } from "./service-areas.service";
import { normalizeSearchQuery } from "./text-normalize";

const DEFAULT_TASHKENT_CENTER: LatLon = { lat: 41.3111, lon: 69.2797 };

const AC_CACHE_TTL_S = 86_400; // 24 ч
const AC_NEGATIVE_TTL_S = 3_600; // 1 ч для пустых ответов
const REV_CACHE_TTL_S = 7 * 86_400; // 7 дней
const ITEM_CACHE_TTL_S = 86_400; // 24 ч для /places/resolve по id

const USER_AC_BUCKET = { capacity: 10, refillPerSec: 5, ttlS: 60 };
const USER_REV_BUCKET = { capacity: 5, refillPerSec: 2, ttlS: 60 };
const UPSTREAM_BUCKETS: Record<GeocodingProviderName, { capacity: number; refillPerSec: number; ttlS: number }> = {
  photon: { capacity: 60, refillPerSec: 40, ttlS: 60 },
  nominatim: { capacity: 2, refillPerSec: 1, ttlS: 60 },
};

type CachedAutocompletePayload = {
  provider: GeocodingProviderName;
  degraded: boolean;
  params: {
    queryNorm: string;
    lang: string;
    biasCell: string;
    limit: number;
  };
  candidates: ProviderCandidate[];
};

type CachedReversePayload = {
  provider: GeocodingProviderName;
  degraded: boolean;
  candidate: ProviderCandidate | null;
};

export type GeocodingGatewayOptions = {
  photon?: GeocodingProvider;
  nominatim?: GeocodingProvider;
  failureThreshold?: number;
  cooldownMs?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isAbortOrTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

export class GeocodingGateway {
  private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">;
  private readonly providers: Record<GeocodingProviderName, GeocodingProvider>;
  private readonly breakers: Record<GeocodingProviderName, CircuitBreaker>;
  private readonly singleFlight = new SingleFlight();

  constructor(deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">, opts: GeocodingGatewayOptions = {}) {
    this.deps = deps;
    this.providers = {
      photon:
        opts.photon ??
        new PhotonProvider({
          baseUrl: deps.config.geocoding.photonUrl,
          userAgent: deps.config.geocoding.userAgent,
        }),
      nominatim:
        opts.nominatim ??
        new NominatimProvider({
          baseUrl: deps.config.geocoding.nominatimUrl,
          userAgent: deps.config.geocoding.userAgent,
        }),
    };
    this.breakers = {
      photon: new CircuitBreaker({
        name: "photon",
        clock: deps.clock,
        failureThreshold: opts.failureThreshold ?? 3,
        cooldownMs: opts.cooldownMs ?? 15_000,
      }),
      nominatim: new CircuitBreaker({
        name: "nominatim",
        clock: deps.clock,
        failureThreshold: opts.failureThreshold ?? 3,
        cooldownMs: opts.cooldownMs ?? 15_000,
      }),
    };
  }

  async getActivePrimaryName(): Promise<GeocodingProviderName> {
    const flag = await getFlag(this.deps.sql, "geo.primary_provider");
    const parsed = GeocodingProviderName.safeParse(flag?.enabled ? flag.payload.provider : undefined);
    if (parsed.success && this.providers[parsed.data].enabled) {
      return parsed.data;
    }
    return "photon";
  }

  private async enforceUserRateLimit(scope: "geo-ac" | "geo-rev", userId: string): Promise<void> {
    const policy = scope === "geo-ac" ? USER_AC_BUCKET : USER_REV_BUCKET;
    const key = `rl:tb:${scope}:${userId}`;
    const decision = await consumeTokenBucket(
      { redis: this.deps.redis, clock: this.deps.clock, log: this.deps.log },
      key,
      policy,
    );
    if (!decision.allowed) {
      throw new DomainError(
        "RATE_LIMITED",
        "Слишком много запросов к геокодеру — подождите немного",
        429,
        { retryAfterS: decision.retryAfterS },
        { "retry-after": String(decision.retryAfterS) },
      );
    }
  }

  private async resolveAreaContext(): Promise<{
    defaultCenter: LatLon;
    isInside: (point: LatLon) => boolean;
  }> {
    const { body } = await getServiceAreas(this.deps);
    const active = body.features.find((f) => f.properties.code === this.deps.config.serviceArea) ?? body.features[0];
    const defaultCenter = active?.properties.defaultCenter ?? DEFAULT_TASHKENT_CENTER;
    const polygons = body.features.map((f) => f.geometry.coordinates);

    return {
      defaultCenter,
      isInside: (point: LatLon) => polygons.some((coords) => isPointInMultiPolygon(point, coords)),
    };
  }

  private async callProviderWithRetry<T>(
    name: GeocodingProviderName,
    allowRetry: boolean,
    fn: (provider: GeocodingProvider) => Promise<T>,
  ): Promise<T> {
    const provider = this.providers[name];
    if (!provider.enabled) {
      throw new Error(`Провайдер ${name} отключён`);
    }

    const breaker = this.breakers[name];
    const upstreamDecision = await consumeTokenBucket(
      { redis: this.deps.redis, clock: this.deps.clock, log: this.deps.log },
      `rl:tb:upstream:${name}`,
      UPSTREAM_BUCKETS[name],
    );
    if (!upstreamDecision.allowed) {
      throw new Error(`Глобальный лимит исходящих запросов к ${name} исчерпан`);
    }

    return breaker.execute(async () => {
      try {
        return await fn(provider);
      } catch (err) {
        if (!allowRetry || isAbortOrTimeout(err)) {
          throw err;
        }
        // Не более одного повтора с небольшим jitter при мгновенном сетевом сбое
        await sleep(30 + Math.floor(Math.random() * 50));
        return fn(provider);
      }
    });
  }

  private async callChain<T>(
    fn: (provider: GeocodingProvider, timeoutMs: number) => Promise<T>,
  ): Promise<{ data: T; provider: GeocodingProviderName; degraded: boolean }> {
    const primary = await this.getActivePrimaryName();
    const fallback: GeocodingProviderName = primary === "photon" ? "nominatim" : "photon";
    const primaryTimeoutMs = this.deps.config.geocoding.timeoutMs;
    const fallbackTimeoutMs = Math.min(500, primaryTimeoutMs);

    try {
      const data = await this.callProviderWithRetry(primary, true, (p) => fn(p, primaryTimeoutMs));
      return { data, provider: primary, degraded: false };
    } catch (primaryErr) {
      const isOpen = primaryErr instanceof CircuitOpenError;
      this.deps.log.warn(
        { provider: primary, circuitOpen: isOpen, err: (primaryErr as Error).message },
        "основной геокодер не ответил — проверяю запасной",
      );

      if (this.providers[fallback].enabled) {
        try {
          const data = await this.callProviderWithRetry(fallback, false, (p) => fn(p, fallbackTimeoutMs));
          return { data, provider: fallback, degraded: true };
        } catch (fallbackErr) {
          this.deps.log.warn(
            { provider: fallback, err: (fallbackErr as Error).message },
            "запасной геокодер тоже недоступен",
          );
        }
      }

      throw new DomainError("GEOCODER_UNAVAILABLE", "Поиск адреса временно недоступен — укажите точку на карте", 503);
    }
  }

  private async cacheItems(candidates: readonly ProviderCandidate[]): Promise<void> {
    if (candidates.length === 0) return;
    try {
      const pipeline = this.deps.redis.multi();
      for (const c of candidates) {
        pipeline.set(`geo:item:${c.provider}:${c.providerRef}`, JSON.stringify(c), "EX", ITEM_CACHE_TTL_S);
      }
      await pipeline.exec();
    } catch {
      // кэш элементов — только ускоритель для /places/resolve
    }
  }

  private async readJsonCache<T>(key: string): Promise<T | null> {
    try {
      const raw = await this.deps.redis.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  private async writeJsonCache(key: string, value: unknown, ttlS: number): Promise<void> {
    try {
      await this.deps.redis.set(key, JSON.stringify(value), "EX", ttlS);
    } catch {
      // сбой записи кэша не ломает ответ
    }
  }

  async autocomplete(userId: string, query: AutocompleteQuery): Promise<AutocompleteResponse> {
    const startedMs = performance.now();
    await this.enforceUserRateLimit("geo-ac", userId);

    const areaCtx = await this.resolveAreaContext();
    const bias: LatLon =
      query.lat !== undefined && query.lon !== undefined ? { lat: query.lat, lon: query.lon } : areaCtx.defaultCenter;

    const queryNorm = normalizeSearchQuery(query.q);
    if (queryNorm.length < 2) {
      return {
        items: [],
        provider: "cache",
        cached: true,
        degraded: false,
        tookMs: Math.round(performance.now() - startedMs),
      };
    }

    const primary = await this.getActivePrimaryName();
    const biasCell = pointToH3Cell(bias, H3_AUTOCOMPLETE_BIAS_RES);
    const fetchLimit = Math.max(query.limit, 10);
    const hash = createHash("sha1")
      .update(`${primary}|${queryNorm}|${query.lang}|${biasCell}|${fetchLimit}`)
      .digest("hex");
    const cacheKey = `geo:ac:${hash}`;

    let payload = await this.readJsonCache<CachedAutocompletePayload>(cacheKey);
    let cached = payload !== null;

    if (!payload) {
      const flight = await this.singleFlight.run<CachedAutocompletePayload>(
        cacheKey,
        async () => {
          const again = await this.readJsonCache<CachedAutocompletePayload>(cacheKey);
          if (again) return again;

          this.deps.log.debug({ provider: primary, biasCell }, "geocoding upstream call (autocomplete)");
          const upstream = await this.callChain((p, timeoutMs) =>
            p.autocomplete({
              query: query.q,
              bias,
              limit: fetchLimit,
              lang: query.lang,
              timeoutMs,
            }),
          );
          const deduped = deduplicateCandidates(upstream.data);
          const built: CachedAutocompletePayload = {
            provider: upstream.provider,
            degraded: upstream.degraded,
            params: { queryNorm, lang: query.lang, biasCell, limit: fetchLimit },
            candidates: deduped,
          };
          const ttl = deduped.length > 0 ? AC_CACHE_TTL_S : AC_NEGATIVE_TTL_S;
          await Promise.all([this.writeJsonCache(cacheKey, built, ttl), this.cacheItems(deduped)]);
          return built;
        },
        {
          redis: this.deps.redis,
          lockKey: `geo:sf:${cacheKey}`,
          lockTtlMs: 3_000,
          readCached: () => this.readJsonCache<CachedAutocompletePayload>(cacheKey),
        },
      );

      payload = flight.value;
      if (flight.shared) {
        cached = true;
        this.deps.log.debug({ biasCell }, "geocoding joined in-flight (autocomplete)");
      }
    }

    // Персональные места подмешиваются ПОСЛЕ общего кэша: в Redis нет userId и домашних адресов
    const [savedPlaces, recentDropoffs, recentPickups] = await Promise.all([
      listSavedPlaces(this.deps.sql, userId),
      listRecentPlaces(this.deps.sql, userId, "dropoff", 10),
      listRecentPlaces(this.deps.sql, userId, "pickup", 5),
    ]);
    const recentMerged = [...recentDropoffs];
    for (const rp of recentPickups) {
      if (!recentMerged.some((r) => r.placeKey === rp.placeKey)) recentMerged.push(rp);
    }

    const items = rerankAutocomplete({
      candidates: payload.candidates,
      savedPlaces,
      recentPlaces: recentMerged,
      rawQuery: query.q,
      queryNorm,
      bias,
      limit: query.limit,
      isInsideServiceArea: areaCtx.isInside,
    });

    const tookMs = Math.round(performance.now() - startedMs);
    // В логах info намеренно НЕТ строки адреса и координат вместе с userId (защита PII, §2.1 / §2.7)
    this.deps.log.info(
      { provider: payload.provider, cached, degraded: payload.degraded, count: items.length, tookMs },
      "geo.autocomplete",
    );

    return {
      items,
      provider: payload.provider,
      cached,
      degraded: payload.degraded,
      tookMs,
    };
  }

  async reverse(userId: string, query: ReverseQuery): Promise<ReverseResponse> {
    const startedMs = performance.now();
    await this.enforceUserRateLimit("geo-rev", userId);

    const point = roundLatLon({ lat: query.lat, lon: query.lon });
    const areaCtx = await this.resolveAreaContext();
    const cellR12 = pointToH3Cell(point, H3_REVERSE_PIN_RES);
    const cacheKey = `geo:rev:${cellR12}:${query.lang}`;

    let payload = await this.readJsonCache<CachedReversePayload>(cacheKey);
    let cached = payload !== null;

    if (!payload) {
      const flight = await this.singleFlight.run<CachedReversePayload>(
        cacheKey,
        async () => {
          const again = await this.readJsonCache<CachedReversePayload>(cacheKey);
          if (again) return again;

          const upstream = await this.callChain((p, timeoutMs) =>
            p.reverse({
              point,
              lang: query.lang,
              timeoutMs,
            }),
          );
          const built: CachedReversePayload = {
            provider: upstream.provider,
            degraded: upstream.degraded,
            candidate: upstream.data,
          };
          const ttl = upstream.data ? REV_CACHE_TTL_S : AC_NEGATIVE_TTL_S;
          await Promise.all([
            this.writeJsonCache(cacheKey, built, ttl),
            upstream.data ? this.cacheItems([upstream.data]) : Promise.resolve(),
          ]);
          return built;
        },
        {
          redis: this.deps.redis,
          lockKey: `geo:sf:${cacheKey}`,
          lockTtlMs: 3_000,
          readCached: () => this.readJsonCache<CachedReversePayload>(cacheKey),
        },
      );
      payload = flight.value;
      if (flight.shared) cached = true;
    }

    const tookMs = Math.round(performance.now() - startedMs);
    this.deps.log.info(
      { provider: payload.provider, cached, degraded: payload.degraded, found: Boolean(payload.candidate), tookMs },
      "geo.reverse",
    );

    if (!payload.candidate) {
      return {
        item: null,
        provider: payload.provider,
        cached,
        degraded: payload.degraded,
        tookMs,
      };
    }

    const c = payload.candidate;
    return {
      item: {
        id: `${c.provider}:${c.providerRef}`,
        providerRef: c.providerRef,
        title: c.title,
        subtitle: c.subtitle,
        precision: c.precision,
        category: c.category,
        address: c.address,
        location: c.location,
        distanceM: distanceMeters(point, c.location),
        inServiceArea: areaCtx.isInside(c.location),
      },
      provider: payload.provider,
      cached,
      degraded: payload.degraded,
      tookMs,
    };
  }

  async resolvePlace(body: ResolvePlaceBody): Promise<ResolvedPlace> {
    const areaCtx = await this.resolveAreaContext();
    const { provider, providerRef } = parseCompoundPlaceId(body.id);

    // 1) Снимок из кэша элементов Redis (после autocomplete / reverse)
    const cachedCandidate =
      provider !== "manual" ? await this.readJsonCache<ProviderCandidate>(`geo:item:${provider}:${providerRef}`) : null;

    // 2) Уже известное место в geo.places или lookup в Nominatim (если включён)
    let title = body.title ?? cachedCandidate?.title ?? null;
    let subtitle = body.subtitle !== undefined ? body.subtitle : (cachedCandidate?.subtitle ?? null);
    let category = body.category ?? cachedCandidate?.category ?? "house";
    let address = body.address ?? cachedCandidate?.address ?? {};
    let location = body.location ?? cachedCandidate?.location ?? null;

    if (!title || !location) {
      const existing = await findCanonicalPlace(this.deps.sql, provider, providerRef);
      if (existing) {
        title = title ?? existing.title;
        subtitle = subtitle ?? existing.subtitle;
        category = existing.category;
        address = existing.address;
        location = location ?? { lat: existing.lat, lon: existing.lon };
      }
    }

    if ((!title || !location) && this.providers.nominatim.enabled && this.providers.nominatim.lookup) {
      const lookedUp = await this.providers.nominatim.lookup(providerRef, {
        lang: "ru",
        timeoutMs: this.deps.config.geocoding.timeoutMs,
      });
      if (lookedUp) {
        title = title ?? lookedUp.title;
        subtitle = subtitle ?? lookedUp.subtitle;
        category = lookedUp.category;
        address = lookedUp.address;
        location = location ?? lookedUp.location;
      }
    }

    if (!title || !location) {
      throw new DomainError(
        "NOT_FOUND",
        "Место не найдено в кэше — передайте title и location выбранной подсказки",
        404,
      );
    }

    const saved = await upsertCanonicalPlace(this.deps.sql, this.deps.clock, {
      provider,
      providerRef,
      title,
      subtitle: subtitle ?? null,
      address,
      category,
      location,
    });

    const loc = { lat: saved.lat, lon: saved.lon };
    return {
      placeId: saved.id,
      provider: saved.provider,
      providerRef: saved.providerRef,
      title: saved.title,
      subtitle: saved.subtitle,
      category: saved.category,
      address: saved.address,
      location: loc,
      inServiceArea: areaCtx.isInside(loc),
    };
  }

  async getProvidersStatus(): Promise<DevGeoProvidersResponse> {
    const [activePrimary, searchQuality] = await Promise.all([
      this.getActivePrimaryName(),
      getSearchQualityStats(this.deps.sql),
    ]);
    const photonSnap = this.breakers.photon.snapshot();
    const nominatimSnap = this.breakers.nominatim.snapshot();

    return {
      activePrimary,
      photon: {
        enabled: this.providers.photon.enabled,
        baseUrl: this.providers.photon.baseUrl,
        ...photonSnap,
      },
      nominatim: {
        enabled: this.providers.nominatim.enabled,
        baseUrl: this.providers.nominatim.baseUrl,
        ...nominatimSnap,
      },
      searchQuality,
    };
  }

  forceOpenProvider(name: GeocodingProviderName, durationMs: number): void {
    this.breakers[name].forceOpen(durationMs);
  }

  resetProvider(name: GeocodingProviderName): void {
    this.breakers[name].reset();
  }

  /** Очистка ключей geo:ac:*, geo:rev:*, geo:item:*, geo:sf:* через неблокирующие SCAN + UNLINK. */
  async flushCache(): Promise<number> {
    let cursor = "0";
    let deleted = 0;
    do {
      const [next, keys] = await this.deps.redis.scan(cursor, "MATCH", "geo:*", "COUNT", 200);
      cursor = next;
      const geocodingKeys = keys.filter(
        (k) =>
          k.startsWith("geo:ac:") || k.startsWith("geo:rev:") || k.startsWith("geo:item:") || k.startsWith("geo:sf:"),
      );
      if (geocodingKeys.length > 0) {
        deleted += await this.deps.redis.unlink(...geocodingKeys);
      }
    } while (cursor !== "0");
    return deleted;
  }

  async inspectRawAndNormalized(userId: string, query: DevGeoInspectQuery): Promise<DevGeoInspectResponse> {
    const areaCtx = await this.resolveAreaContext();
    const bias =
      query.lat !== undefined && query.lon !== undefined ? { lat: query.lat, lon: query.lon } : areaCtx.defaultCenter;

    const provider = this.providers[query.provider];
    const rawStarted = performance.now();
    let raw: unknown = null;
    let rawError: string | null = null;

    if (!provider.enabled) {
      rawError = `Провайдер ${query.provider} не настроен (задайте URL в .env)`;
    } else {
      try {
        raw = await provider.fetchRawAutocomplete({
          query: query.q,
          bias,
          limit: query.limit,
          lang: query.lang,
          timeoutMs: this.deps.config.geocoding.timeoutMs,
        });
      } catch (err) {
        rawError = (err as Error).message;
      }
    }
    const rawTookMs = Math.round(performance.now() - rawStarted);

    let normalized: AutocompleteResponse | null = null;
    let normalizedError: string | null = null;
    try {
      normalized = await this.autocomplete(userId, {
        q: query.q,
        lat: bias.lat,
        lon: bias.lon,
        limit: query.limit,
        lang: query.lang,
      });
    } catch (err) {
      normalizedError = (err as Error).message;
    }

    return {
      provider: query.provider,
      raw,
      rawTookMs,
      rawError,
      normalized,
      normalizedError,
    };
  }
}

function parseCompoundPlaceId(id: string): { provider: PlaceProvider; providerRef: string } {
  if (id.startsWith("photon:")) {
    return { provider: "photon", providerRef: id.slice("photon:".length) };
  }
  if (id.startsWith("nominatim:")) {
    return { provider: "nominatim", providerRef: id.slice("nominatim:".length) };
  }
  if (id.startsWith("manual:")) {
    return { provider: "manual", providerRef: id.slice("manual:".length) };
  }
  if (id.startsWith("osm:")) {
    return { provider: "photon", providerRef: id };
  }
  return { provider: "manual", providerRef: id };
}
