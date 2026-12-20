import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type CancelOrderBody,
  CancelOrderResponse,
  type CancelReason,
  type CreateOrderBody,
  CreateOrderResponse,
  DevOutboxStatsResponse,
  OrderActiveResponse,
  OrderDto,
  OrderHistoryResponse,
} from "@taxi/contracts";
import { z } from "zod";
import { useToasts } from "../stores/toasts";
import { apiRequest } from "./client";

const OrderWrapped = z.object({ order: OrderDto });
const toastError = (err: Error) => useToasts.getState().push({ kind: "error", title: err.message });

export const useActivePassengerOrder = (enabled = true) =>
  useQuery({
    queryKey: ["orders", "active"],
    queryFn: () => apiRequest("/api/v1/orders/active", { schema: OrderActiveResponse }),
    enabled,
    refetchInterval: 8_000,
  });

export const usePassengerOrderHistory = (enabled = true) =>
  useQuery({
    queryKey: ["orders", "history"],
    queryFn: () => apiRequest("/api/v1/orders?limit=20", { schema: OrderHistoryResponse }),
    enabled,
  });

export const useCreateOrder = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, idempotencyKey }: { body: CreateOrderBody; idempotencyKey: string }) =>
      apiRequest("/api/v1/orders", {
        method: "POST",
        body,
        headers: { "idempotency-key": idempotencyKey },
        schema: CreateOrderResponse,
      }),
    onSuccess: (res) => {
      qc.setQueryData(["orders", "active"], { order: res.order });
      qc.invalidateQueries({ queryKey: ["orders", "history"] });
    },
    onError: toastError,
  });
};

export const useCancelPassengerOrder = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, body }: { orderId: string; body: CancelOrderBody }) =>
      apiRequest(`/api/v1/orders/${orderId}/cancel`, {
        method: "POST",
        body,
        schema: CancelOrderResponse,
      }),
    onSuccess: (res) => {
      qc.setQueryData(["orders", "active"], { order: null });
      qc.invalidateQueries({ queryKey: ["orders", "history"] });
      useToasts.getState().push({
        kind: "info",
        title: "Заказ отменён",
        detail: res.cancelFeeApplicable ? "Применима плата за отмену (Фаза 10)" : "Отмена бесплатна",
      });
    },
    onError: toastError,
  });
};

export const useActiveDriverOrder = (enabled = true) =>
  useQuery({
    queryKey: ["driver", "orders", "active"],
    queryFn: () => apiRequest("/api/v1/driver/orders/active", { schema: OrderActiveResponse }),
    enabled,
    refetchInterval: 5_000,
  });

export const useDriverOrderAction = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      orderId,
      action,
      body = {},
    }: {
      orderId: string;
      action: "arrive" | "start" | "complete" | "cancel" | "no-show";
      body?: Record<string, unknown>;
    }) =>
      apiRequest(`/api/v1/driver/orders/${orderId}/${action}`, {
        method: "POST",
        body,
        schema: OrderWrapped,
      }),
    onSuccess: (res) => {
      const active =
        res.order.status === "completed" || res.order.status === "cancelled" || res.order.status === "searching"
          ? null
          : res.order;
      qc.setQueryData(["driver", "orders", "active"], { order: active });
      qc.invalidateQueries({ queryKey: ["driver", "state"] });
    },
    onError: toastError,
  });
};

export const useAdminOrders = (status?: string, enabled = true) =>
  useQuery({
    queryKey: ["admin", "orders", status ?? "all"],
    queryFn: () =>
      apiRequest(`/api/v1/admin/orders?limit=25${status ? `&status=${status}` : ""}`, {
        schema: OrderHistoryResponse,
      }),
    enabled,
    refetchInterval: 5_000,
  });

export const useDevAssignOrder = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, driverId }: { orderId: string; driverId: string }) =>
      apiRequest(`/api/v1/dev/orders/${orderId}/assign`, {
        method: "POST",
        body: { driverId },
        schema: OrderWrapped,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
      qc.invalidateQueries({ queryKey: ["orders", "active"] });
      useToasts.getState().push({ kind: "info", title: "Водитель назначен вручную (dev)" });
    },
    onError: toastError,
  });
};

export const useDevOutboxStats = (enabled = true) =>
  useQuery({
    queryKey: ["dev", "outbox", "stats"],
    queryFn: () => apiRequest("/api/v1/dev/outbox/stats", { schema: DevOutboxStatsResponse }),
    enabled,
    refetchInterval: 2_000,
  });

export const useDevOutboxToggle = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (pause: boolean) =>
      apiRequest(`/api/v1/dev/outbox/${pause ? "pause" : "resume"}`, {
        method: "POST",
        schema: DevOutboxStatsResponse,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["dev", "outbox", "stats"] }),
    onError: toastError,
  });
};

export const CANCEL_REASON_LABELS: Record<CancelReason, string> = {
  changed_plans: "Изменились планы",
  driver_too_far: "Машина слишком далеко",
  wrong_car: "Не та машина",
  car_problem: "Проблема с машиной",
  traffic: "Пробка",
  no_show: "Пассажир не вышел",
  passenger_asked: "Пассажир попросил отменить",
  admin_action: "Отмена админом",
  other: "Другое",
};
