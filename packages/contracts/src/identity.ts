import { z } from "zod";

export const UserRole = z.enum(["passenger", "driver", "admin"]);
export type UserRole = z.infer<typeof UserRole>;

/** Минимальный профиль пользователя в Фазах 2–3 (dev-заголовок X-Dev-User-Id, до JWT в Фазе 4). */
export const DevUser = z.object({
  id: z.uuid(),
  displayName: z.string().min(1),
  role: UserRole,
});
export type DevUser = z.infer<typeof DevUser>;

/** GET /api/v1/dev/users — список сидированных пользователей для переключения в dev-режиме. */
export const DevUserList = z.object({
  items: z.array(DevUser),
});
export type DevUserList = z.infer<typeof DevUserList>;
