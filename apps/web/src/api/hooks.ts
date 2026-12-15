import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AutocompleteResponse,
  CreateQuotesResponse,
  DevCacheFlushResponse,
  DevGeoInspectResponse,
  DevGeoProvidersResponse,
  type DevRouteInspectBody,
  DevRouteInspectResponse,
  DevRoutingHealthResponse,
  type DevSimulatePricingBody,
  DevSimulatePricingResponse,
  type DevTableRequestBody,
  DevTableResponse,
  DevUserList,
  FeatureFlag,
  FeatureFlagList,
  type FeatureFlagUpdate,
  type GeocodingLang,
  type GeocodingProviderName,
  HealthLive,
  HealthReady,
  InstanceList,
  type LatLon,
  MapConfig,
  MetaResponse,
  type PlaceRole,
  PublicTariffList,
  RecentPlace,
  RecentPlaceList,
  type RecentPlaceUpsert,
  ResolvedPlace,
  type ResolvePlaceBody,
  ReverseResponse,
  SavedPlace,
  type SavedPlaceCreate,
  SavedPlaceList,
  type SavedPlaceUpdate,
  type SearchFeedbackBody,
  ServiceAreaCollection,
} from "@taxi/contracts";
import { H3_AUTOCOMPLETE_BIAS_RES, H3_REVERSE_PIN_RES, pointToH3Cell } from "@taxi/geo";
import { z } from "zod";
import { useAppStore } from "../stores/app";
import { toastError } from "../stores/toasts";
import { ApiError, apiRequest } from "./client";

/** TanStack Query — кэш данных сервера: сам перезапрашивает, хранит последнее значение, знает о загрузке и ошибках. */

export const useLive = () =>
  useQuery({
    queryKey: ["health", "live"],
    queryFn: () => apiRequest("/health/live", { schema: HealthLive }),
    refetchInterval: 5_000,
    retry: false,
  });

export const useReady = () =>
  useQuery({
    queryKey: ["health", "ready"],
    queryFn: () => apiRequest("/health/ready", { schema: HealthReady, acceptStatus: [503] }),
    refetchInterval: 5_000,
    retry: false,
  });

/** Время сервера + смещение часов браузера (компенсируем половину времени в пути, как NTP). */
export const useMeta = () => {
  const setServerOffset = useAppStore((s) => s.setServerOffset);
  return useQuery({
    queryKey: ["meta"],
    queryFn: async () => {
      const t0 = Date.now();
      const meta = await apiRequest("/api/v1/meta", { schema: MetaResponse });
      const t1 = Date.now();
      setServerOffset(Math.round(new Date(meta.serverTime).getTime() - (t0 + t1) / 2));
      return meta;
    },
    refetchInterval: 30_000,
    retry: false,
  });
};

export const useFlags = () =>
  useQuery({
    queryKey: ["dev", "flags"],
    queryFn: () => apiRequest("/api/v1/dev/flags", { schema: FeatureFlagList }),
    retry: false,
  });

export const useUpdateFlag = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ key, ...body }: FeatureFlagUpdate & { key: string }) =>
      apiRequest(`/api/v1/dev/flags/${encodeURIComponent(key)}`, { method: "PUT", body, schema: FeatureFlag }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dev", "flags"] });
      qc.invalidateQueries({ queryKey: ["config", "map"] });
      qc.invalidateQueries({ queryKey: ["dev", "geo-providers"] });
    },
    onError: toastError,
  });
};

export const useInstances = () =>
  useQuery({
    queryKey: ["dev", "instances"],
    queryFn: () => apiRequest("/api/v1/dev/instances", { schema: InstanceList }),
    refetchInterval: 10_000,
    retry: false,
  });

export const useDevUsers = () =>
  useQuery({
    queryKey: ["dev", "users"],
    queryFn: () => apiRequest("/api/v1/dev/users", { schema: DevUserList }),
    staleTime: 5 * 60_000,
  });

/** Откуда брать карту (источник тайлов и стили) — решает сервер, флаг tiles.mode */
export const useMapConfig = () =>
  useQuery({
    queryKey: ["config", "map"],
    queryFn: () => apiRequest("/api/v1/config/map", { schema: MapConfig }),
    staleTime: 60_000,
  });

/** Зоны обслуживания (GeoJSON). Сервер кэширует их в Redis и отдаёт ETag. */
export const useServiceAreas = () =>
  useQuery({
    queryKey: ["geo", "service-areas"],
    queryFn: () => apiRequest("/api/v1/geo/service-areas", { schema: ServiceAreaCollection }),
    staleTime: 5 * 60_000,
  });

// --- Фаза 2: Геокодинг, сохранённые и недавние места ---

const retryOnRateLimit = (failureCount: number, error: Error) =>
  error instanceof ApiError && error.status === 429 && failureCount < 2;

const rateLimitDelay = (_attempt: number, error: Error) =>
  error instanceof ApiError && error.retryAfterS ? error.retryAfterS * 1_000 : 1_000;

export function useAutocomplete(params: {
  query: string;
  bias: LatLon | null;
  sessionId: string;
  lang?: GeocodingLang;
  enabled?: boolean;
}) {
  const devUserId = useAppStore((s) => s.devUserId);
  const trimmed = params.query.trim();
  const bias = params.bias ?? { lat: 41.3111, lon: 69.2797 };
  const biasCell = pointToH3Cell(bias, H3_AUTOCOMPLETE_BIAS_RES);
  const lang = params.lang ?? "ru";
  const canRun = (params.enabled ?? true) && trimmed.length >= 2;

  return useQuery({
    queryKey: ["geo", "ac", devUserId, trimmed.toLocaleLowerCase("ru"), biasCell, lang],
    enabled: canRun,
    placeholderData: keepPreviousData,
    staleTime: 5 * 60_000,
    gcTime: 30 * 60_000,
    retry: retryOnRateLimit,
    retryDelay: rateLimitDelay,
    queryFn: ({ signal }) => {
      const qs = new URLSearchParams({
        q: trimmed,
        lat: bias.lat.toFixed(6),
        lon: bias.lon.toFixed(6),
        limit: "8",
        lang,
        session: params.sessionId,
      });
      return apiRequest(`/api/v1/geo/autocomplete?${qs.toString()}`, {
        schema: AutocompleteResponse,
        signal,
      });
    },
  });
}

export function useReverseGeocode(point: LatLon | null, opts: { enabled?: boolean; lang?: GeocodingLang } = {}) {
  const devUserId = useAppStore((s) => s.devUserId);
  const lang = opts.lang ?? "ru";
  const cellR12 = point ? pointToH3Cell(point, H3_REVERSE_PIN_RES) : null;

  return useQuery({
    queryKey: ["geo", "rev", cellR12, lang, devUserId],
    enabled: Boolean(point && cellR12 && (opts.enabled ?? true)),
    staleTime: 10 * 60_000,
    gcTime: 30 * 60_000,
    retry: retryOnRateLimit,
    retryDelay: rateLimitDelay,
    queryFn: ({ signal }) => {
      if (!point) throw new Error("Точка не задана");
      const qs = new URLSearchParams({
        lat: point.lat.toFixed(6),
        lon: point.lon.toFixed(6),
        lang,
      });
      return apiRequest(`/api/v1/geo/reverse?${qs.toString()}`, {
        schema: ReverseResponse,
        signal,
      });
    },
  });
}

export function useSavedPlaces() {
  const devUserId = useAppStore((s) => s.devUserId);
  return useQuery({
    queryKey: ["places", "saved", devUserId],
    queryFn: () => apiRequest("/api/v1/me/places/saved", { schema: SavedPlaceList }),
    staleTime: 60_000,
  });
}

export function useCreateSavedPlace() {
  const qc = useQueryClient();
  const devUserId = useAppStore((s) => s.devUserId);
  return useMutation({
    mutationFn: (body: SavedPlaceCreate) =>
      apiRequest("/api/v1/me/places/saved", { method: "POST", body, schema: SavedPlace }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["places", "saved", devUserId] }),
    onError: toastError,
  });
}

export function useUpdateSavedPlace() {
  const qc = useQueryClient();
  const devUserId = useAppStore((s) => s.devUserId);
  return useMutation({
    mutationFn: ({ id, ...body }: SavedPlaceUpdate & { id: string }) =>
      apiRequest(`/api/v1/me/places/saved/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body,
        schema: SavedPlace,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["places", "saved", devUserId] }),
    onError: toastError,
  });
}

export function useDeleteSavedPlace() {
  const qc = useQueryClient();
  const devUserId = useAppStore((s) => s.devUserId);
  return useMutation({
    mutationFn: (id: string) =>
      apiRequest(`/api/v1/me/places/saved/${encodeURIComponent(id)}`, {
        method: "DELETE",
        schema: z.null(),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["places", "saved", devUserId] }),
    onError: toastError,
  });
}

export function useRecentPlaces(role: PlaceRole, limit = 10) {
  const devUserId = useAppStore((s) => s.devUserId);
  return useQuery({
    queryKey: ["places", "recent", devUserId, role, limit],
    queryFn: () =>
      apiRequest(`/api/v1/me/places/recent?role=${role}&limit=${limit}`, {
        schema: RecentPlaceList,
      }),
    staleTime: 30_000,
  });
}

export function useRecordRecentPlace() {
  const qc = useQueryClient();
  const devUserId = useAppStore((s) => s.devUserId);
  return useMutation({
    mutationFn: (body: RecentPlaceUpsert) =>
      apiRequest("/api/v1/me/places/recent", { method: "POST", body, schema: RecentPlace }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ["places", "recent", devUserId, vars.role] });
    },
  });
}

export function useResolvePlace() {
  return useMutation({
    mutationFn: (body: ResolvePlaceBody) =>
      apiRequest("/api/v1/geo/places/resolve", { method: "POST", body, schema: ResolvedPlace }),
  });
}

export function useRecordSearchFeedback() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SearchFeedbackBody) =>
      apiRequest("/api/v1/geo/search-feedback", { method: "POST", body, schema: z.null() }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["dev", "geo-providers"] }),
  });
}

// --- Dev-панель геокодера ---

export const useDevGeoProviders = () =>
  useQuery({
    queryKey: ["dev", "geo-providers"],
    queryFn: () => apiRequest("/api/v1/dev/geo/providers", { schema: DevGeoProvidersResponse }),
    refetchInterval: 3_000,
    retry: false,
  });

export const useForceOpenGeoProvider = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, durationMs = 20_000 }: { name: GeocodingProviderName; durationMs?: number }) =>
      apiRequest(`/api/v1/dev/geo/providers/${name}/force-open`, {
        method: "POST",
        body: { durationMs },
        schema: DevGeoProvidersResponse,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["dev", "geo-providers"] }),
    onError: toastError,
  });
};

export const useResetGeoProvider = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: GeocodingProviderName) =>
      apiRequest(`/api/v1/dev/geo/providers/${name}/reset`, {
        method: "POST",
        schema: DevGeoProvidersResponse,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["dev", "geo-providers"] }),
    onError: toastError,
  });
};

export const useFlushGeoCache = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/dev/geo/cache/flush", {
        method: "POST",
        schema: DevCacheFlushResponse,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["geo", "ac"] });
      qc.invalidateQueries({ queryKey: ["geo", "rev"] });
    },
    onError: toastError,
  });
};

export const useDevGeoInspect = () =>
  useMutation({
    mutationFn: (params: {
      provider: GeocodingProviderName;
      q: string;
      lat?: number;
      lon?: number;
      lang?: GeocodingLang;
    }) => {
      const qs = new URLSearchParams({
        provider: params.provider,
        q: params.q,
        lang: params.lang ?? "ru",
        limit: "8",
      });
      if (params.lat !== undefined && params.lon !== undefined) {
        qs.set("lat", params.lat.toFixed(6));
        qs.set("lon", params.lon.toFixed(6));
      }
      return apiRequest(`/api/v1/dev/geo/inspect?${qs.toString()}`, {
        schema: DevGeoInspectResponse,
      });
    },
    onError: toastError,
  });

// --- Фаза 3: Маршруты, тарифы, котировки (quotes) и матрица /table ---

export function usePublicTariffs(serviceArea?: string) {
  const qs = serviceArea ? `?serviceArea=${encodeURIComponent(serviceArea)}` : "";
  return useQuery({
    queryKey: ["pricing", "tariffs", serviceArea ?? "default"],
    queryFn: () => apiRequest(`/api/v1/pricing/tariffs${qs}`, { schema: PublicTariffList }),
    staleTime: 5 * 60_000,
  });
}

export function useQuotesQuery(params: {
  pickup: { lat: number; lon: number; title?: string | null } | null;
  dropoff: { lat: number; lon: number; title?: string | null } | null;
  routeId: string;
  enabled: boolean;
  refreshEpoch?: number;
}) {
  const devUserId = useAppStore((s) => s.devUserId);
  const pKey = params.pickup ? `${params.pickup.lat.toFixed(5)},${params.pickup.lon.toFixed(5)}` : null;
  const dKey = params.dropoff ? `${params.dropoff.lat.toFixed(5)},${params.dropoff.lon.toFixed(5)}` : null;

  return useQuery({
    queryKey: ["pricing", "quotes", devUserId, pKey, dKey, params.routeId, params.refreshEpoch ?? 0],
    enabled: Boolean(params.enabled && params.pickup && params.dropoff),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: retryOnRateLimit,
    retryDelay: rateLimitDelay,
    queryFn: ({ signal }) => {
      if (!params.pickup || !params.dropoff) throw new Error("Точки не выбраны");
      return apiRequest("/api/v1/pricing/quotes", {
        method: "POST",
        body: {
          pickup: {
            lat: params.pickup.lat,
            lon: params.pickup.lon,
            title: params.pickup.title ?? null,
          },
          dropoff: {
            lat: params.dropoff.lat,
            lon: params.dropoff.lon,
            title: params.dropoff.title ?? null,
          },
          routeId: params.routeId,
        },
        schema: CreateQuotesResponse,
        signal,
      });
    },
  });
}

export const useDevRoutingHealth = () =>
  useQuery({
    queryKey: ["dev", "routing-health"],
    queryFn: () => apiRequest("/api/v1/dev/routing/health", { schema: DevRoutingHealthResponse }),
    refetchInterval: 3_000,
    retry: false,
  });

export const useForceOpenOsrm = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (durationMs?: number) =>
      apiRequest("/api/v1/dev/routing/force-open", {
        method: "POST",
        body: { durationMs: durationMs ?? 20_000 },
        schema: DevRoutingHealthResponse,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dev", "routing-health"] });
      qc.invalidateQueries({ queryKey: ["pricing", "quotes"] });
    },
    onError: toastError,
  });
};

export const useResetOsrm = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/dev/routing/reset", {
        method: "POST",
        schema: DevRoutingHealthResponse,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dev", "routing-health"] });
      qc.invalidateQueries({ queryKey: ["pricing", "quotes"] });
    },
    onError: toastError,
  });
};

export const useDevRouteInspect = () =>
  useMutation({
    mutationFn: (body: ReturnType<typeof DevRouteInspectBody.parse>) =>
      apiRequest("/api/v1/dev/routing/inspect", {
        method: "POST",
        body,
        schema: DevRouteInspectResponse,
      }),
    onError: toastError,
  });

export const useDevRoutingTable = () =>
  useMutation({
    mutationFn: (body: DevTableRequestBody) =>
      apiRequest("/api/v1/dev/routing/table", {
        method: "POST",
        body,
        schema: DevTableResponse,
        timeoutMs: 10_000,
      }),
    onError: toastError,
  });

export const useDevSimulatePricing = () =>
  useMutation({
    mutationFn: (body: DevSimulatePricingBody) =>
      apiRequest("/api/v1/dev/pricing/simulate", {
        method: "POST",
        body,
        schema: DevSimulatePricingResponse,
      }),
    onError: toastError,
  });
