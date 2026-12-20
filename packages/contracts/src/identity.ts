import { z } from "zod";

export const UserRole = z.enum(["passenger", "driver", "admin"]);
export type UserRole = z.infer<typeof UserRole>;

export const UserStatus = z.enum(["active", "blocked", "deleted"]);
export type UserStatus = z.infer<typeof UserStatus>;

/** Пользователь в ответах API: телефон только в маскированном виде (+998 ** ***-45-67). */
export const PublicUser = z.object({
  id: z.uuid(),
  displayName: z.string().nullable(),
  roles: z.array(UserRole),
  phoneMasked: z.string().nullable(),
});
export type PublicUser = z.infer<typeof PublicUser>;

// --- Вход по телефону: одноразовый код (OTP) ---

export const OtpRequestBody = z.object({
  phone: z.string().trim().min(5).max(32),
});
export type OtpRequestBody = z.infer<typeof OtpRequestBody>;

export const OtpRequestResponse = z.object({
  otpRequestId: z.uuid(),
  expiresAt: z.iso.datetime(),
  resendAvailableAt: z.iso.datetime(),
  codeLength: z.number().int().positive(),
});
export type OtpRequestResponse = z.infer<typeof OtpRequestResponse>;

export const OtpVerifyBody = z.object({
  otpRequestId: z.uuid(),
  code: z.string().regex(/^\d{6}$/, "Код — 6 цифр"),
  /** Подпись устройства для списка «Мои устройства»: «Chrome · driver.localhost» */
  deviceName: z.string().trim().max(80).optional(),
});
export type OtpVerifyBody = z.infer<typeof OtpVerifyBody>;

export const AuthSessionRef = z.object({ id: z.uuid() });

/** Ответ на успешный вход: access-токен в теле (живёт в памяти вкладки), refresh — в httpOnly-cookie. */
export const AuthTokenResponse = z.object({
  accessToken: z.string().min(10),
  accessTokenExpiresAt: z.iso.datetime(),
  user: PublicUser.extend({ isNew: z.boolean() }),
  session: AuthSessionRef,
});
export type AuthTokenResponse = z.infer<typeof AuthTokenResponse>;

/** POST /auth/refresh: новый access-токен + актуальный пользователь (роли могли поменяться). */
export const RefreshResponse = z.object({
  accessToken: z.string().min(10),
  accessTokenExpiresAt: z.iso.datetime(),
  user: PublicUser,
  session: AuthSessionRef,
});
export type RefreshResponse = z.infer<typeof RefreshResponse>;

/** GET /.well-known/jwks.json — публичные ключи для проверки подписи access-токенов. */
export const JwksResponse = z.object({
  keys: z.array(
    z.object({
      kty: z.string(),
      crv: z.string().optional(),
      x: z.string().optional(),
      kid: z.string(),
      alg: z.string(),
      use: z.string(),
    }),
  ),
});
export type JwksResponse = z.infer<typeof JwksResponse>;

// --- Профиль и сессии текущего пользователя ---

export const DriverProfileStatus = z.enum(["draft", "pending_review", "approved", "rejected", "suspended"]);
export type DriverProfileStatus = z.infer<typeof DriverProfileStatus>;

export const MeResponse = PublicUser.extend({
  status: UserStatus,
  createdAt: z.iso.datetime(),
  driverProfile: z.object({ status: DriverProfileStatus, version: z.number().int() }).nullable(),
});
export type MeResponse = z.infer<typeof MeResponse>;

export const MeUpdateBody = z.object({
  displayName: z.string().trim().min(1).max(60),
});
export type MeUpdateBody = z.infer<typeof MeUpdateBody>;

export const SessionItem = z.object({
  id: z.uuid(),
  deviceName: z.string().nullable(),
  userAgent: z.string().nullable(),
  ip: z.string().nullable(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  current: z.boolean(),
});
export type SessionItem = z.infer<typeof SessionItem>;

export const SessionList = z.object({ items: z.array(SessionItem) });

export const SessionIdParams = z.object({ id: z.uuid() });
export type SessionList = z.infer<typeof SessionList>;

export const RevokeOthersResponse = z.object({ revoked: z.number().int().nonnegative() });
export type RevokeOthersResponse = z.infer<typeof RevokeOthersResponse>;

// --- Dev-инструменты аутентификации (только APP_ENV != production) ---

/** GET /api/v1/dev/users — сидированные пользователи для кнопок быстрого входа. */
export const DevUser = PublicUser;
export type DevUser = z.infer<typeof DevUser>;

export const DevUserList = z.object({ items: z.array(DevUser) });
export type DevUserList = z.infer<typeof DevUserList>;

export const DevLoginAsBody = z.object({
  userId: z.uuid(),
  deviceName: z.string().trim().max(80).optional(),
});
export type DevLoginAsBody = z.infer<typeof DevLoginAsBody>;

export const SmsInboxItem = z.object({
  id: z.string(),
  toMasked: z.string(),
  text: z.string(),
  purpose: z.string(),
  createdAt: z.iso.datetime(),
});
export type SmsInboxItem = z.infer<typeof SmsInboxItem>;

export const SmsInbox = z.object({ items: z.array(SmsInboxItem) });
export type SmsInbox = z.infer<typeof SmsInbox>;

export const DevJobParams = z.object({ name: z.enum(["driver-documents-expiry", "auth-tokens-cleanup"]) });

export const DevJobRunResponse = z.object({
  job: z.string(),
  acquired: z.boolean(),
  affected: z.number().int().nonnegative(),
  tookMs: z.number().nonnegative(),
});
export type DevJobRunResponse = z.infer<typeof DevJobRunResponse>;
