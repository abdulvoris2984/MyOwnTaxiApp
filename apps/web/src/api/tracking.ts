import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AdminDriverTrackResponse,
  AdminLiveDriversResponse,
  DevTrackingStatsResponse,
  DriverShiftListResponse,
  DriverStateResponse,
  EndShiftResponse,
  NearbyDriversResponse,
  type StartShiftBody,
  StartShiftResponse,
  TakeoverShiftResponse,
} from "@taxi/contracts";
import { z } from "zod";
import { useToasts } from "../stores/toasts";
import { apiRequest } from "./client";

const AnySchema = z.unknown();
const toastError = (err: Error) => useToasts.getState().push({ kind: "error", title: err.message });

export const useDriverState = (enabled = true) =>
  useQuery({
    queryKey: ["driver", "state"],
    queryFn: () => apiRequest("/api/v1/driver/state", { schema: DriverStateResponse }),
    enabled,
    refetchInterval: 10_000,
  });

export const useDriverShifts = (enabled = true) =>
  useQuery({
    queryKey: ["driver", "shifts"],
    queryFn: () => apiRequest("/api/v1/driver/shifts?limit=10", { schema: DriverShiftListResponse }),
    enabled,
  });

export const useStartShift = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: StartShiftBody) =>
      apiRequest("/api/v1/driver/shifts", {
        method: "POST",
        body,
        schema: StartShiftResponse,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["driver", "state"] });
      qc.invalidateQueries({ queryKey: ["driver", "shifts"] });
      useToasts.getState().push({ kind: "info", title: "Вы на линии!" });
    },
    onError: toastError,
  });
};

export const usePauseShift = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/driver/shifts/current/pause", { method: "POST", schema: DriverStateResponse }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["driver", "state"] }),
    onError: toastError,
  });
};

export const useResumeShift = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/driver/shifts/current/resume", { method: "POST", schema: DriverStateResponse }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["driver", "state"] }),
    onError: toastError,
  });
};

export const useEndShift = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiRequest("/api/v1/driver/shifts/current/end", { method: "POST", schema: EndShiftResponse }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["driver", "state"] });
      qc.invalidateQueries({ queryKey: ["driver", "shifts"] });
      useToasts.getState().push({
        kind: "info",
        title: "Смена завершена",
        detail: `На линии: ${Math.max(1, Math.round(res.onlineSeconds / 60))} мин`,
      });
    },
    onError: toastError,
  });
};

export const useTakeoverShift = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/driver/shifts/current/takeover", { method: "POST", schema: TakeoverShiftResponse }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["driver", "state"] });
      useToasts.getState().push({ kind: "info", title: "Смена перехвачена на это устройство" });
    },
    onError: toastError,
  });
};

export const useNearbyDrivers = (lat: number, lon: number, vehicleClass = "econom", enabled = true) =>
  useQuery({
    queryKey: ["drivers", "nearby", lat.toFixed(3), lon.toFixed(3), vehicleClass],
    queryFn: () =>
      apiRequest(`/api/v1/drivers/nearby?lat=${lat}&lon=${lon}&class=${vehicleClass}&limit=15`, {
        schema: NearbyDriversResponse,
      }),
    enabled,
    refetchInterval: 10_000,
  });

export const useAdminLiveDrivers = (enabled = true) =>
  useQuery({
    queryKey: ["admin", "drivers", "live"],
    queryFn: () => apiRequest("/api/v1/admin/drivers/live", { schema: AdminLiveDriversResponse }),
    enabled,
    refetchInterval: 3_000,
  });

export const useAdminDriverTrack = (driverId: string | null) =>
  useQuery({
    queryKey: ["admin", "drivers", "track", driverId],
    queryFn: () =>
      apiRequest(`/api/v1/admin/drivers/${driverId}/track?match=true`, { schema: AdminDriverTrackResponse }),
    enabled: Boolean(driverId),
  });

export const useDevTrackingStats = (enabled = true) =>
  useQuery({
    queryKey: ["dev", "tracking", "stats"],
    queryFn: () => apiRequest("/api/v1/dev/tracking/stats", { schema: DevTrackingStatsResponse }),
    enabled,
    refetchInterval: 3_000,
  });

export const useDevTrackingSweep = () =>
  useMutation({
    mutationFn: () => apiRequest("/api/v1/dev/tracking/sweep", { method: "POST", schema: AnySchema }),
    onSuccess: () => useToasts.getState().push({ kind: "info", title: "Уборщик протухших водителей выполнен" }),
    onError: toastError,
  });
