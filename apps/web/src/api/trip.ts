import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChatListResponse,
  PublicShareTripResponse,
  ShareLinkResponse,
  TripChatMessageDto,
  TripSnapshotResponse,
} from "@taxi/contracts";
import { z } from "zod";
import { useToasts } from "../stores/toasts";
import { apiRequest } from "./client";

const toastError = (err: Error) => useToasts.getState().push({ kind: "error", title: err.message });

export const useTripSnapshot = (orderId: string | null | undefined, enabled = true) =>
  useQuery({
    queryKey: ["trip", "snapshot", orderId],
    queryFn: () => apiRequest(`/api/v1/orders/${orderId}/trip`, { schema: TripSnapshotResponse }),
    enabled: Boolean(orderId) && enabled,
    refetchInterval: 4_000,
  });

export const useTripChat = (orderId: string | null | undefined, enabled = true) =>
  useQuery({
    queryKey: ["trip", "chat", orderId],
    queryFn: () => apiRequest(`/api/v1/orders/${orderId}/chat`, { schema: ChatListResponse }),
    enabled: Boolean(orderId) && enabled,
    refetchInterval: 3_000,
  });

export const useSendTripChat = (orderId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) =>
      apiRequest(`/api/v1/orders/${orderId}/chat`, {
        method: "POST",
        body: { id, text },
        schema: z.object({ message: TripChatMessageDto }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["trip", "chat", orderId] });
      qc.invalidateQueries({ queryKey: ["trip", "snapshot", orderId] });
    },
    onError: toastError,
  });
};

export const useMarkChatRead = (orderId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (upToId: string) =>
      apiRequest(`/api/v1/orders/${orderId}/chat/read`, {
        method: "POST",
        body: { upToId },
        schema: z.object({ marked: z.number() }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["trip", "chat", orderId] });
      qc.invalidateQueries({ queryKey: ["trip", "snapshot", orderId] });
    },
  });
};

export const useCreateShareLink = (orderId: string) =>
  useMutation({
    mutationFn: () => apiRequest(`/api/v1/orders/${orderId}/share`, { method: "POST", schema: ShareLinkResponse }),
    onError: toastError,
  });

export const useRevokeShareLink = (orderId: string) =>
  useMutation({
    mutationFn: () =>
      apiRequest(`/api/v1/orders/${orderId}/share`, {
        method: "DELETE",
        schema: z.object({ revoked: z.number() }),
      }),
    onError: toastError,
  });

export const usePublicSharedTrip = (token: string | undefined) =>
  useQuery({
    queryKey: ["share", "public", token],
    queryFn: () => apiRequest(`/api/v1/share/${token}`, { schema: PublicShareTripResponse }),
    enabled: Boolean(token),
    refetchInterval: 5_000,
    retry: false,
  });
