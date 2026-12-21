import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SurgeConfigDto, SurgeConversionResponse, SurgeHeatmapResponse, SurgeTickResult } from "@taxi/contracts";
import { z } from "zod";
import { useToasts } from "../stores/toasts";
import { apiRequest } from "./client";

const toastError = (err: Error) => useToasts.getState().push({ kind: "error", title: err.message });

export const useSurgeHeatmap = (area = "tas", enabled = true) =>
  useQuery({
    queryKey: ["surge", "heatmap", area],
    queryFn: () => apiRequest(`/api/v1/surge/heatmap?area=${area}`, { schema: SurgeHeatmapResponse }),
    enabled,
    refetchInterval: 15_000,
  });

export const useSurgeConfig = (area = "tas", enabled = true) =>
  useQuery({
    queryKey: ["admin", "surge", "config", area],
    queryFn: () => apiRequest(`/api/v1/admin/surge/config/${area}`, { schema: SurgeConfigDto }),
    enabled,
  });

export const useSurgeConversion = (enabled = true) =>
  useQuery({
    queryKey: ["admin", "surge", "conversion"],
    queryFn: () => apiRequest("/api/v1/admin/surge/conversion", { schema: SurgeConversionResponse }),
    enabled,
  });

export const useSurgeEmergency = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { area: string; enabled: boolean; reason?: string }) =>
      apiRequest("/api/v1/admin/surge/emergency", { method: "POST", body, schema: SurgeConfigDto }),
    onSuccess: (cfg) => {
      qc.invalidateQueries({ queryKey: ["surge"] });
      qc.invalidateQueries({ queryKey: ["admin", "surge"] });
      useToasts.getState().push({
        kind: "info",
        title: cfg.emergency ? "Аварийный режим Surge ВКЛ (×1.0 везде)" : "Аварийный режим Surge ВЫКЛ",
      });
    },
    onError: toastError,
  });
};

export const useSurgeTick = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (area: string) =>
      apiRequest("/api/v1/dev/surge/tick", { method: "POST", body: { area }, schema: SurgeTickResult }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["surge"] });
      useToasts.getState().push({
        kind: "info",
        title: `Шаг Surge v${res.version}: ${res.surgedCells}/${res.activeCells} ячеек (макс ×${res.maxMultiplier})`,
      });
    },
    onError: toastError,
  });
};

export const useSurgeOverride = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { area: string; cell: string; multiplier: number; ttlS?: number }) =>
      apiRequest("/api/v1/dev/surge/override", {
        method: "PUT",
        body,
        schema: z.object({ ok: z.literal(true), cell: z.string(), multiplier: z.number() }),
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["surge"] });
      useToasts.getState().push({ kind: "info", title: `Override ${res.cell}: ×${res.multiplier}` });
    },
    onError: toastError,
  });
};
