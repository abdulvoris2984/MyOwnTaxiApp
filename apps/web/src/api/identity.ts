import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AdminBlockResponse,
  AdminDriverDetails,
  AdminDriverList,
  AuthTokenResponse,
  DevJobRunResponse,
  type DocumentKind,
  DriverDocument,
  DriverProfile,
  type DriverProfileCreateBody,
  type DriverProfilePatchBody,
  type DriverProfileStatus,
  MeResponse,
  OtpRequestResponse,
  RevokeOthersResponse,
  SessionList,
  SmsInbox,
  type VehicleCreateBody,
} from "@taxi/contracts";
import { useEffect, useState } from "react";
import { z } from "zod";
import { applySession, refreshSession } from "../auth/session";
import { hasRole, useAuthStore, useUserKey } from "../stores/auth";
import { apiBlob, apiRequest, apiUpload } from "./client";
import { isApiError } from "./errors";

// --- Вход ---

export const requestOtp = (phone: string) =>
  apiRequest("/api/v1/auth/otp/request", { method: "POST", body: { phone }, schema: OtpRequestResponse });

export async function verifyOtp(otpRequestId: string, code: string) {
  const res = await apiRequest("/api/v1/auth/otp/verify", {
    method: "POST",
    body: { otpRequestId, code },
    schema: AuthTokenResponse,
  });
  applySession(res);
  return res;
}

export async function devLoginAs(userId: string) {
  const res = await apiRequest("/api/v1/dev/auth/login-as", {
    method: "POST",
    body: { userId },
    schema: AuthTokenResponse,
  });
  applySession(res);
  return res;
}

// --- Текущий пользователь и «Мои устройства» ---

export const useMe = () => {
  const userKey = useUserKey();
  return useQuery({
    queryKey: ["me", userKey],
    queryFn: () => apiRequest("/api/v1/me", { schema: MeResponse }),
    enabled: userKey !== "anon",
  });
};

export const useUpdateMe = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (displayName: string) =>
      apiRequest("/api/v1/me", { method: "PATCH", body: { displayName }, schema: MeResponse }),
    onSuccess: async (me) => {
      // Роли в токене не изменились, поэтому новый токен не нужен — достаточно обновить имя в памяти вкладки
      useAuthStore.getState().patchUser(me);
      await qc.invalidateQueries({ queryKey: ["me"] });
    },
  });
};

export const useSessions = () => {
  const userKey = useUserKey();
  return useQuery({
    queryKey: ["me", "sessions", userKey],
    queryFn: () => apiRequest("/api/v1/me/sessions", { schema: SessionList }),
    enabled: userKey !== "anon",
    refetchInterval: 10_000,
  });
};

export const useRevokeSession = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiRequest(`/api/v1/me/sessions/${id}`, { method: "DELETE", schema: z.null() }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "sessions"] }),
  });
};

export const useRevokeOthers = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiRequest("/api/v1/me/sessions/revoke-others", { method: "POST", schema: RevokeOthersResponse }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "sessions"] }),
  });
};

// --- Водитель ---

export const useDriverProfile = () => {
  const userKey = useUserKey();
  const isDriver = useAuthStore((s) => hasRole(s.user, "driver"));
  return useQuery({
    queryKey: ["driver", "profile", userKey],
    queryFn: () => apiRequest("/api/v1/driver/profile", { schema: DriverProfile }),
    enabled: isDriver,
    retry: (count, err) => !isApiError(err, "NOT_FOUND") && count < 2,
    refetchInterval: (q) => (q.state.data?.status === "pending_review" ? 5_000 : false),
  });
};

function useProfileMutation<V>(fn: (vars: V) => Promise<DriverProfile>) {
  const qc = useQueryClient();
  const userKey = useUserKey();
  return useMutation({
    mutationFn: fn,
    onSuccess: (profile) => qc.setQueryData(["driver", "profile", userKey], profile),
  });
}

/** «Стать водителем»: профиль + роль driver. Роль попадёт в токен только после refresh — делаем его сразу. */
export const useCreateDriverProfile = () =>
  useProfileMutation(async (body: DriverProfileCreateBody) => {
    const profile = await apiRequest("/api/v1/driver/profile", { method: "POST", body, schema: DriverProfile });
    await refreshSession();
    return profile;
  });

export const usePatchDriverProfile = () =>
  useProfileMutation((body: DriverProfilePatchBody) =>
    apiRequest("/api/v1/driver/profile", { method: "PATCH", body, schema: DriverProfile }),
  );

export const useAddVehicle = () =>
  useProfileMutation((body: VehicleCreateBody) =>
    apiRequest("/api/v1/driver/vehicles", { method: "POST", body, schema: DriverProfile }),
  );

export const useMakeVehicleCurrent = () =>
  useProfileMutation((id: string) =>
    apiRequest(`/api/v1/driver/vehicles/${id}/make-current`, { method: "POST", schema: DriverProfile }),
  );

export const useSubmitProfile = () =>
  useProfileMutation((version: number) =>
    apiRequest("/api/v1/driver/profile/submit", { method: "POST", body: { version }, schema: DriverProfile }),
  );

export const useWithdrawProfile = () =>
  useProfileMutation((version: number) =>
    apiRequest("/api/v1/driver/profile/withdraw", { method: "POST", body: { version }, schema: DriverProfile }),
  );

export function useUploadDocument() {
  const qc = useQueryClient();
  const [progress, setProgress] = useState<number | null>(null);
  const mutation = useMutation({
    mutationFn: async (vars: { kind: DocumentKind; file: File; expiresAt?: string }) => {
      const form = new FormData();
      form.append("kind", vars.kind);
      if (vars.expiresAt) form.append("expiresAt", vars.expiresAt);
      form.append("file", vars.file); // файл — последним: поля формы сервер читает до него
      setProgress(0);
      try {
        return await apiUpload("/api/v1/driver/documents", form, DriverDocument, setProgress);
      } finally {
        setProgress(null);
      }
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["driver", "profile"] }),
  });
  return { ...mutation, progress };
}

/** Документ как object URL для <img>/<a>: Bearer в <img src> не передать, поэтому скачиваем blob. */
export function useDocumentUrl(documentId: string | null) {
  const query = useQuery({
    queryKey: ["driver", "document-file", documentId],
    queryFn: () => apiBlob(`/api/v1/driver/documents/${documentId}/file`),
    enabled: Boolean(documentId),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!query.data) return;
    const objectUrl = URL.createObjectURL(query.data);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [query.data]);
  return { url, type: query.data?.type ?? null, isError: query.isError, error: query.error };
}

// --- Админка ---

export const useAdminQueue = (status: DriverProfileStatus) =>
  useInfiniteQuery({
    queryKey: ["admin", "drivers", status],
    queryFn: ({ pageParam }) =>
      apiRequest(
        `/api/v1/admin/drivers?status=${status}&limit=20${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`,
        { schema: AdminDriverList },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: 10_000,
  });

export const useAdminDriver = (userId: string) =>
  useQuery({
    queryKey: ["admin", "driver", userId],
    queryFn: () => apiRequest(`/api/v1/admin/drivers/${userId}`, { schema: AdminDriverDetails }),
  });

export type AdminAction =
  | { kind: "approve"; version: number; vehicleClass: string }
  | { kind: "reject"; version: number; reason: string }
  | { kind: "suspend"; version: number; reason?: string }
  | { kind: "reinstate"; version: number; reason?: string };

export const useAdminAction = (userId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ kind, ...body }: AdminAction) =>
      apiRequest(`/api/v1/admin/drivers/${userId}/${kind}`, { method: "POST", body, schema: AdminDriverDetails }),
    onSuccess: (details) => {
      qc.setQueryData(["admin", "driver", userId], details);
      void qc.invalidateQueries({ queryKey: ["admin", "drivers"] });
    },
    onError: () => qc.invalidateQueries({ queryKey: ["admin", "driver", userId] }),
  });
};

export const useBlockUser = (userId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { block: true; reason: string } | { block: false }) =>
      apiRequest(`/api/v1/admin/users/${userId}/${vars.block ? "block" : "unblock"}`, {
        method: "POST",
        body: vars.block ? { reason: vars.reason } : undefined,
        schema: AdminBlockResponse,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "driver", userId] }),
  });
};

// --- Dev ---

export const useSmsInbox = (enabled = true) =>
  useQuery({
    queryKey: ["dev", "sms-inbox"],
    queryFn: () => apiRequest("/api/v1/dev/sms-inbox", { schema: SmsInbox }),
    refetchInterval: 2_000,
    enabled,
  });

export const useRunJob = () =>
  useMutation({
    mutationFn: (name: "driver-documents-expiry" | "auth-tokens-cleanup") =>
      apiRequest(`/api/v1/dev/jobs/${name}/run`, { method: "POST", schema: DevJobRunResponse }),
  });
