import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type AddCardBody,
  DriverBalanceResponse,
  FinalFareResponse,
  FinanceInvariantsResponse,
  PaymentMethodDto,
  PayoutDto,
  PromoValidateResponse,
  type RatingBody,
  RatingDto,
  ReceiptResponse,
  TipResponse,
  TrialBalanceResponse,
} from "@taxi/contracts";
import { z } from "zod";
import { useToasts } from "../stores/toasts";
import { apiRequest } from "./client";

const toastError = (err: Error) => useToasts.getState().push({ kind: "error", title: err.message });

export const useOrderFare = (orderId: string | null | undefined, enabled = true) =>
  useQuery({
    queryKey: ["payments", "fare", orderId],
    queryFn: () => apiRequest(`/api/v1/orders/${orderId}/fare`, { schema: FinalFareResponse }),
    enabled: Boolean(orderId) && enabled,
    retry: 2,
  });

export const useOrderReceipt = (orderId: string | null | undefined, enabled = true) =>
  useQuery({
    queryKey: ["payments", "receipt", orderId],
    queryFn: () => apiRequest(`/api/v1/orders/${orderId}/receipt`, { schema: ReceiptResponse }),
    enabled: Boolean(orderId) && enabled,
    retry: 2,
  });

export const useCreateTip = (orderId: string) =>
  useMutation({
    mutationFn: ({ amountMinor, idempotencyKey }: { amountMinor: number; idempotencyKey: string }) =>
      apiRequest(`/api/v1/orders/${orderId}/tip`, {
        method: "POST",
        body: { amountMinor },
        headers: { "idempotency-key": idempotencyKey },
        schema: TipResponse,
      }),
    onSuccess: () => useToasts.getState().push({ kind: "info", title: "Спасибо! Чаевые отправлены водителю" }),
    onError: toastError,
  });

export const useSubmitRating = (orderId: string) =>
  useMutation({
    mutationFn: (body: RatingBody) =>
      apiRequest(`/api/v1/orders/${orderId}/rating`, { method: "POST", body, schema: RatingDto }),
    onSuccess: (res) =>
      useToasts.getState().push({
        kind: "info",
        title: `Оценка ${res.stars}★ сохранена`,
        detail: res.pairBlocked ? "Этот водитель больше не будет назначен вам" : undefined,
      }),
    onError: toastError,
  });

export const useDriverBalance = (enabled = true) =>
  useQuery({
    queryKey: ["driver", "balance"],
    queryFn: () => apiRequest("/api/v1/driver/balance", { schema: DriverBalanceResponse }),
    enabled,
    refetchInterval: 10_000,
  });

export const useCreatePayout = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ amountMinor, idempotencyKey }: { amountMinor: number; idempotencyKey: string }) =>
      apiRequest("/api/v1/driver/payouts", {
        method: "POST",
        body: { amountMinor },
        headers: { "idempotency-key": idempotencyKey },
        schema: PayoutDto,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["driver", "balance"] });
      useToasts.getState().push({ kind: "info", title: "Выплата выполнена" });
    },
    onError: toastError,
  });
};

export const useConfirmCash = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, collected }: { orderId: string; collected: boolean }) =>
      apiRequest(`/api/v1/driver/orders/${orderId}/cash`, {
        method: "POST",
        body: { collected },
        schema: z.object({ status: z.string() }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["driver", "balance"] });
      useToasts.getState().push({ kind: "info", title: "Статус наличной оплаты сохранён" });
    },
    onError: toastError,
  });
};

export const usePaymentMethods = (enabled = true) =>
  useQuery({
    queryKey: ["payments", "methods"],
    queryFn: () => apiRequest("/api/v1/payments/methods", { schema: z.object({ items: z.array(PaymentMethodDto) }) }),
    enabled,
  });

export const useAddPaymentMethod = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AddCardBody) =>
      apiRequest("/api/v1/payments/methods", { method: "POST", body, schema: PaymentMethodDto }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["payments", "methods"] });
      useToasts.getState().push({ kind: "info", title: "Карта добавлена (mock-токенизация)" });
    },
    onError: toastError,
  });
};

export const useValidatePromo = () =>
  useMutation({
    mutationFn: (body: { code: string; fareMinor: number }) =>
      apiRequest("/api/v1/promos/validate", { method: "POST", body, schema: PromoValidateResponse }),
    onError: toastError,
  });

export const useTrialBalance = (enabled = true) =>
  useQuery({
    queryKey: ["admin", "ledger", "trial-balance"],
    queryFn: () => apiRequest("/api/v1/admin/ledger/trial-balance", { schema: TrialBalanceResponse }),
    enabled,
    refetchInterval: 8_000,
  });

export const useFinanceInvariants = () =>
  useMutation({
    mutationFn: () => apiRequest("/api/v1/dev/finance/invariants", { schema: FinanceInvariantsResponse }),
    onError: toastError,
  });
