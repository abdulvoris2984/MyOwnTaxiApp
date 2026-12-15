import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FeatureFlag,
  FeatureFlagList,
  type FeatureFlagUpdate,
  HealthLive,
  HealthReady,
  InstanceList,
  MapConfig,
  MetaResponse,
  ServiceAreaCollection,
} from "@taxi/contracts";
import { useAppStore } from "../stores/app";
import { toastError } from "../stores/toasts";
import { apiRequest } from "./client";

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
    onSuccess: () => qc.invalidateQueries({ queryKey: ["dev", "flags"] }),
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
