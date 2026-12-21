import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AcceptOfferResponse,
  CurrentOfferResponse,
  type DeclineReason,
  DispatchBatchSummaryDto,
  DispatchChaosDto,
  DispatchConfigDto,
  DispatchMetricsResponse,
  DispatchSessionInspectResponse,
  InvariantsReportResponse,
} from "@taxi/contracts";
import { z } from "zod";
import { useToasts } from "../stores/toasts";
import { apiRequest } from "./client";

const toastError = (err: Error) => useToasts.getState().push({ kind: "error", title: err.message });

export const useCurrentOffer = (enabled = true) =>
  useQuery({
    queryKey: ["driver", "offer", "current"],
    queryFn: () => apiRequest("/api/v1/driver/offers/current", { schema: CurrentOfferResponse }),
    enabled,
    refetchInterval: 3_000,
  });

export const useAcceptOffer = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (offerId: string) =>
      apiRequest(`/api/v1/driver/offers/${offerId}/accept`, {
        method: "POST",
        schema: AcceptOfferResponse,
      }),
    onSuccess: (res) => {
      qc.setQueryData(["driver", "offer", "current"], { offer: null, acceptanceRate: null });
      qc.setQueryData(["driver", "orders", "active"], { order: res.order });
      qc.invalidateQueries({ queryKey: ["driver", "state"] });
      useToasts.getState().push({ kind: "info", title: "Заказ ваш — можно ехать к пассажиру" });
    },
    onError: (err) => {
      qc.invalidateQueries({ queryKey: ["driver", "offer", "current"] });
      toastError(err);
    },
  });
};

export const useDeclineOffer = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ offerId, reason }: { offerId: string; reason: DeclineReason }) =>
      apiRequest(`/api/v1/driver/offers/${offerId}/decline`, {
        method: "POST",
        body: { reason },
        schema: z.unknown(),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["driver", "offer", "current"] });
      qc.invalidateQueries({ queryKey: ["driver", "state"] });
      useToasts.getState().push({ kind: "info", title: "Оффер отклонён" });
    },
    onError: toastError,
  });
};

export const useDispatchMetrics = (window: "1h" | "6h" | "24h" = "1h", enabled = true) =>
  useQuery({
    queryKey: ["admin", "dispatch", "metrics", window],
    queryFn: () => apiRequest(`/api/v1/admin/dispatch/metrics?window=${window}`, { schema: DispatchMetricsResponse }),
    enabled,
    refetchInterval: 5_000,
  });

export const useDispatchSessionInspect = (orderId: string | null) =>
  useQuery({
    queryKey: ["admin", "dispatch", "session", orderId],
    queryFn: () => apiRequest(`/api/v1/admin/dispatch/sessions/${orderId}`, { schema: DispatchSessionInspectResponse }),
    enabled: Boolean(orderId && orderId.length >= 32),
  });

const DevDispatchStateSchema = z.object({ config: DispatchConfigDto, chaos: DispatchChaosDto });

export const useDevDispatchConfig = (enabled = true) =>
  useQuery({
    queryKey: ["dev", "dispatch", "config"],
    queryFn: () => apiRequest("/api/v1/dev/dispatch/config", { schema: DevDispatchStateSchema }),
    enabled,
  });

export const useUpdateDispatchConfig = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<DispatchConfigDto>) =>
      apiRequest("/api/v1/dev/dispatch/config", { method: "PUT", body: patch, schema: DispatchConfigDto }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dev", "dispatch", "config"] });
      useToasts.getState().push({ kind: "info", title: "Параметры диспетчеризации обновлены" });
    },
    onError: toastError,
  });
};

export const useUpdateDispatchChaos = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<DispatchChaosDto>) =>
      apiRequest("/api/v1/dev/chaos", { method: "PUT", body: patch, schema: DispatchChaosDto }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dev", "dispatch", "config"] });
      useToasts.getState().push({ kind: "info", title: "Хаос-флаги обновлены" });
    },
    onError: toastError,
  });
};

export const useDevInvariants = () =>
  useMutation({
    mutationFn: () => apiRequest("/api/v1/dev/invariants", { schema: InvariantsReportResponse }),
    onError: toastError,
  });

export const useForceReconcile = () =>
  useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/dev/dispatch/reconcile", {
        method: "POST",
        schema: z.object({ fixes: z.number(), details: z.array(z.string()) }),
      }),
    onError: toastError,
  });

export const useDispatchBatches = (limit = 15, enabled = true) =>
  useQuery({
    queryKey: ["admin", "dispatch", "batches", limit],
    queryFn: () =>
      apiRequest(`/api/v1/admin/dispatch/batches?limit=${limit}`, {
        schema: z.object({ batches: z.array(DispatchBatchSummaryDto) }),
      }),
    enabled,
    refetchInterval: 5_000,
  });

export const useRunBatchCycle = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/dev/dispatch/batch/run", {
        method: "POST",
        schema: z.object({ batch: DispatchBatchSummaryDto.nullable() }),
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["admin", "dispatch", "batches"] });
      qc.invalidateQueries({ queryKey: ["admin", "dispatch", "metrics"] });
      useToasts.getState().push({
        kind: "info",
        title: res.batch
          ? `Батч выполнен: назначено ${res.batch.matchedCount}/${res.batch.ordersCount}`
          : "Нет ожидающих заказов или свободных водителей для батча",
      });
    },
    onError: toastError,
  });
};
