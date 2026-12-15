import { create } from "zustand";
import { ApiError } from "../api/client";

export type Toast = { id: number; kind: "error" | "info"; title: string; detail?: string };

type ToastState = {
  toasts: Toast[];
  push: (toast: Omit<Toast, "id">) => void;
  dismiss: (id: number) => void;
};

let nextId = 1;

export const useToasts = create<ToastState>((set) => ({
  toasts: [],
  push: (toast) => {
    const id = nextId++;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { ...toast, id }] }));
    setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), 6_000);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

/** Показать ошибку так, чтобы по ней можно было найти запись в логах сервера: код + requestId. */
export function toastError(err: unknown): void {
  if (err instanceof ApiError) {
    useToasts
      .getState()
      .push({ kind: "error", title: err.message, detail: `${err.code} · requestId ${err.requestId}` });
  } else {
    useToasts.getState().push({ kind: "error", title: "Неожиданная ошибка", detail: String(err) });
  }
}
