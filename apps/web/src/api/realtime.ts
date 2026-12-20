import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type AdminNoticeBody,
  AdminNoticeResponse,
  AdminRealtimeStatsResponse,
  type DevAckDelayBody,
  type DevRealtimeEmitBody,
  DevRealtimeEmitResponse,
  type DevRealtimeTrimBody,
  NotificationsListResponse,
  type RealtimeNamespace,
  RealtimeSnapshotResponse,
} from "@taxi/contracts";
import { z } from "zod";
import { useToasts } from "../stores/toasts";
import { apiRequest } from "./client";

const AnySchema = z.unknown();
const toastError = (err: Error) => useToasts.getState().push({ kind: "error", title: err.message });

export async function fetchRealtimeSnapshot(ns: RealtimeNamespace) {
  return apiRequest(`/api/v1/me/realtime/snapshot?ns=${ns}`, {
    schema: RealtimeSnapshotResponse,
  });
}

export const useNotifications = (ns: RealtimeNamespace | null, enabled: boolean) =>
  useQuery({
    queryKey: ["notifications", ns],
    queryFn: () =>
      apiRequest(`/api/v1/me/notifications?ns=${ns}&limit=20`, {
        schema: NotificationsListResponse,
      }),
    enabled: Boolean(ns && enabled),
    staleTime: 15_000,
  });

export const useMarkNotificationRead = (ns: RealtimeNamespace | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiRequest(`/api/v1/me/notifications/${id}/read`, { method: "POST", schema: AnySchema }),
    onSuccess: () => {
      if (ns) qc.invalidateQueries({ queryKey: ["notifications", ns] });
    },
    onError: toastError,
  });
};

export const useMarkAllNotificationsRead = (ns: RealtimeNamespace | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/me/notifications/read-all", {
        method: "POST",
        body: { ns },
        schema: AnySchema,
      }),
    onSuccess: () => {
      if (ns) qc.invalidateQueries({ queryKey: ["notifications", ns] });
    },
    onError: toastError,
  });
};

export const useAdminRealtimeStats = (enabled = true) =>
  useQuery({
    queryKey: ["admin", "realtime", "stats"],
    queryFn: () => apiRequest("/api/v1/admin/realtime/stats", { schema: AdminRealtimeStatsResponse }),
    enabled,
    refetchInterval: 10_000,
  });

export const useAdminSendNotice = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AdminNoticeBody) =>
      apiRequest("/api/v1/admin/realtime/notice", {
        method: "POST",
        body,
        schema: AdminNoticeResponse,
      }),
    onSuccess: (res) => {
      useToasts.getState().push({
        kind: "info",
        title: `Рассылка отправлена (${res.recipientsCount} получателей)`,
        detail: res.text,
      });
      qc.invalidateQueries({ queryKey: ["admin", "realtime", "stats"] });
    },
    onError: toastError,
  });
};

export const useDevRealtimeEmit = () =>
  useMutation({
    mutationFn: (body: DevRealtimeEmitBody) =>
      apiRequest("/api/v1/dev/realtime/emit", {
        method: "POST",
        body,
        schema: DevRealtimeEmitResponse,
      }),
    onError: toastError,
  });

export const useDevTrimStream = () =>
  useMutation({
    mutationFn: (body: DevRealtimeTrimBody) =>
      apiRequest("/api/v1/dev/realtime/trim-stream", {
        method: "POST",
        body,
        schema: AnySchema,
      }),
    onSuccess: () => useToasts.getState().push({ kind: "info", title: "Поток Redis Stream обрезан" }),
    onError: toastError,
  });

export const useDevAckDelay = () =>
  useMutation({
    mutationFn: (body: DevAckDelayBody) =>
      apiRequest("/api/v1/dev/realtime/ack-delay", {
        method: "POST",
        body,
        schema: AnySchema,
      }),
    onSuccess: (_data, vars) =>
      useToasts.getState().push({ kind: "info", title: `Задержка ack dev.echo: ${vars.delayMs} мс` }),
    onError: toastError,
  });
