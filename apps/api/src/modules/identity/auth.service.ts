import type {
  AdminBlockResponse,
  AuthTokenResponse,
  OtpRequestResponse,
  PublicUser,
  RefreshResponse,
} from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import { consumeTokenBucket } from "../../platform/rate-limit/token-bucket";
import { getFlag } from "../dev";
import { type AuthUser, issueAccessToken, verifyAccessTokenDetailed } from "./access-token";
import { type RequestMeta, recordAuthEvent } from "./auth-events";
import { generateOtpCode, generateRefreshToken, hmacSha256, safeEqual, sha256 } from "./crypto";
import { denySessions, isSessionDenied } from "./denylist";
import type { JwtKeyStore } from "./jwt-keys";
import { maskPhone, normalizePhone } from "./phone";
import {
  findRefreshForUpdate,
  findSessionOwner,
  insertRefreshToken,
  insertSession,
  markRefreshUsed,
  type RevokeReason,
  revokeSession,
  revokeUserSessions,
  touchSession,
} from "./sessions.repository";
import type { SmsSender } from "./sms";
import { findUserById, setUserStatus, toPublicUser, type UserRecord, upsertUserByPhone } from "./users.repository";

export const OTP_TTL_S = 300;
export const OTP_RESEND_COOLDOWN_S = 60;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_DAILY_LIMIT = 10;
export const OTP_CODE_LENGTH = 6;
const OTP_IP_BUCKET = { capacity: 20, refillPerSec: 20 / 3600, ttlS: 3600 };

export const REFRESH_TTL_DAYS = 30;
export const SESSION_MAX_DAYS = 90;
const DAY_MS = 86_400_000;

export const REFRESH_COOKIE = "refresh";
export const REFRESH_COOKIE_PATH = "/api/v1/auth";

export const otpKey = (id: string) => `auth:otp:${id}`;
export const otpCooldownKey = (phone: string) => `auth:otp:cooldown:${phone}`;
export const otpDailyKey = (phone: string, yyyymmdd: string) => `auth:otp:daily:${phone}:${yyyymmdd}`;
const smsBudgetKey = (epochMin: number) => `rl:global:sms:${epochMin}`;

/**
 * Одна попытка проверки кода — атомарно на Lua: «есть ли ключ → +1 к попыткам → вернуть хеш».
 * Обычный HINCRBY на уже истёкшем ключе создал бы новый хеш БЕЗ TTL — вечный мусор в Redis.
 */
const OTP_ATTEMPT_LUA = `
if redis.call("EXISTS", KEYS[1]) == 0 then
  return false
end
local attempts = redis.call("HINCRBY", KEYS[1], "attempts", 1)
local data = redis.call("HMGET", KEYS[1], "phone", "codeHash")
return { attempts, data[1], data[2] }
`;

export type RequestContext = RequestMeta & { deviceName: string | null };

export type IssuedLogin = {
  response: AuthTokenResponse;
  refreshToken: string;
  refreshExpiresAt: Date;
};

export type RefreshOutcome = {
  response: RefreshResponse;
  /** null — сработало окно терпимости: новый cookie браузер уже получил из первого ответа */
  refreshToken: string | null;
  refreshExpiresAt: Date | null;
};

type AuthDeps = Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log"> & {
  jwtKeys: JwtKeyStore;
  sms: SmsSender;
};

/**
 * Аутентификация (ADR 0019, 0020): вход по телефону и OTP, сессии, ротация refresh-токенов,
 * обнаружение кражи, выход и отзыв. Авторизацию (права и политики) делают guards.ts и policies.ts.
 */
export type SessionsRevokedHook = (sessionIds: string[], reason: string) => void | Promise<void>;

export class AuthService {
  private onSessionsRevoked?: SessionsRevokedHook;

  constructor(private readonly deps: AuthDeps) {}

  setOnSessionsRevoked(hook: SessionsRevokedHook): void {
    this.onSessionsRevoked = hook;
  }

  private async emitSessionsRevoked(sessionIds: string[], reason: string): Promise<void> {
    if (sessionIds.length === 0 || !this.onSessionsRevoked) return;
    try {
      await this.onSessionsRevoked(sessionIds, reason);
    } catch (err) {
      this.deps.log.warn({ err, sessionIds, reason }, "не удалось уведомить realtime об отзыве сессий");
    }
  }

  private get denylistTtlS(): number {
    // Запас на допуск часов: access-токен живёт accessTtl + 30 с clockTolerance
    return this.deps.config.auth.accessTtlS + 60;
  }

  // --- OTP: запрос кода ---

  async requestOtp(phoneInput: string, ctx: RequestMeta): Promise<OtpRequestResponse> {
    const phone = normalizePhone(phoneInput);
    if (!phone) {
      throw new DomainError("PHONE_INVALID", "Неверный номер телефона. Пример: +998 90 123 45 67", 400);
    }
    const now = this.deps.clock.now();
    const { redis } = this.deps;

    // 1) Лимит на IP (token bucket из Фазы 2): 20 запросов в час
    const ipDecision = await consumeTokenBucket(
      { redis, clock: this.deps.clock, log: this.deps.log },
      `rl:tb:otp-ip:${ctx.ip ?? "unknown"}`,
      OTP_IP_BUCKET,
    );
    if (!ipDecision.allowed) {
      throw new DomainError("RATE_LIMITED", "Слишком много запросов кода с этого адреса", 429, undefined, {
        "retry-after": String(ipDecision.retryAfterS),
      });
    }

    // 2) Не чаще раза в 60 с на номер: SET NX EX — атомарная «проверка и установка» одной командой
    const cooldownSet = await redis.set(otpCooldownKey(phone), "1", "EX", OTP_RESEND_COOLDOWN_S, "NX");
    if (cooldownSet !== "OK") {
      const pttl = Math.max(0, await redis.pttl(otpCooldownKey(phone)));
      const resendAvailableAt = new Date(now.getTime() + pttl);
      throw new DomainError(
        "OTP_RESEND_TOO_EARLY",
        "Новый код можно запросить чуть позже",
        429,
        { resendAvailableAt: resendAvailableAt.toISOString() },
        { "retry-after": String(Math.max(1, Math.ceil(pttl / 1000))) },
      );
    }

    // 3) Не больше 10 кодов в сутки на номер
    const day = now.toISOString().slice(0, 10).replaceAll("-", "");
    const dailyKey = otpDailyKey(phone, day);
    const daily = await redis.incr(dailyKey);
    if (daily === 1) await redis.expire(dailyKey, 86_400);
    if (daily > OTP_DAILY_LIMIT) {
      throw new DomainError("OTP_DAILY_LIMIT", "Превышен суточный лимит кодов для этого номера", 429);
    }

    // 4) Глобальный бюджет SMS в минуту — защита кошелька от SMS pumping
    const epochMin = Math.floor(now.getTime() / 60_000);
    const sent = await redis.incr(smsBudgetKey(epochMin));
    if (sent === 1) await redis.expire(smsBudgetKey(epochMin), 120);
    if (sent > this.deps.config.auth.smsGlobalPerMin) {
      this.deps.log.error({ sent }, "исчерпан глобальный бюджет SMS в минуту");
      throw new DomainError(
        "RATE_LIMITED",
        "Сервис временно ограничил отправку SMS, попробуйте через минуту",
        429,
        undefined,
        {
          "retry-after": "60",
        },
      );
    }

    // 5) Код и его HMAC: в Redis лежит только хеш, привязанный к otpRequestId
    const otpRequestId = newId();
    const code = this.deps.config.auth.devOtpFixed ?? generateOtpCode();
    const codeHash = hmacSha256(this.deps.config.auth.pepper, "otp", `${otpRequestId}:${code}`).toString("hex");
    await redis
      .multi()
      .hset(otpKey(otpRequestId), { phone, codeHash, attempts: "0", createdAt: now.toISOString() })
      .expire(otpKey(otpRequestId), OTP_TTL_S)
      .exec();

    await this.deps.sms.send({
      to: phone,
      text: `YandexClone: код входа ${code}. Никому его не сообщайте.`,
      purpose: "login",
    });
    await recordAuthEvent(this.deps.sql, {
      type: "otp_requested",
      phoneMasked: maskPhone(phone),
      request: ctx,
      at: now,
    });

    // Ответ одинаков для существующих и новых номеров — нельзя выяснить, кто зарегистрирован (enumeration)
    return {
      otpRequestId,
      expiresAt: new Date(now.getTime() + OTP_TTL_S * 1000).toISOString(),
      resendAvailableAt: new Date(now.getTime() + OTP_RESEND_COOLDOWN_S * 1000).toISOString(),
      codeLength: OTP_CODE_LENGTH,
    };
  }

  // --- OTP: проверка кода и вход ---

  async verifyOtp(input: { otpRequestId: string; code: string }, ctx: RequestContext): Promise<IssuedLogin> {
    const { redis, sql } = this.deps;
    const now = this.deps.clock.now();
    const key = otpKey(input.otpRequestId);

    const raw = (await redis.eval(OTP_ATTEMPT_LUA, 1, key)) as [number, string | null, string | null] | null;
    if (!raw) {
      throw new DomainError("OTP_EXPIRED", "Код истёк или уже использован — запросите новый", 410);
    }
    const [attempts, phone, storedHashHex] = raw;
    if (!phone || !storedHashHex) {
      await redis.del(key);
      throw new DomainError("OTP_EXPIRED", "Код истёк — запросите новый", 410);
    }
    if (attempts > OTP_MAX_ATTEMPTS) {
      await redis.del(key);
      throw new DomainError("OTP_TOO_MANY_ATTEMPTS", "Слишком много неверных попыток — запросите новый код", 429);
    }

    const expected = Buffer.from(storedHashHex, "hex");
    const actual = hmacSha256(this.deps.config.auth.pepper, "otp", `${input.otpRequestId}:${input.code}`);
    if (!safeEqual(expected, actual)) {
      const attemptsLeft = OTP_MAX_ATTEMPTS - attempts;
      await recordAuthEvent(sql, {
        type: "otp_failed",
        phoneMasked: maskPhone(phone),
        meta: { attemptsLeft },
        request: ctx,
        at: now,
      });
      if (attemptsLeft <= 0) {
        await redis.del(key); // код «сгорел»
        throw new DomainError("OTP_TOO_MANY_ATTEMPTS", "Слишком много неверных попыток — запросите новый код", 429);
      }
      throw new DomainError("OTP_INVALID", "Неверный код", 400, { attemptsLeft });
    }

    // Одноразовость под гонкой: оба параллельных verify прошли сравнение, но DEL вернёт 1 только одному
    const deleted = await redis.del(key);
    if (deleted !== 1) {
      throw new DomainError("OTP_ALREADY_USED", "Этот код уже использован", 409);
    }

    const { user, isNew } = await upsertUserByPhone(sql, { id: newId(), phoneE164: phone, now });
    if (user.status !== "active") {
      throw new DomainError("USER_BLOCKED", "Аккаунт заблокирован. Обратитесь в поддержку", 403);
    }
    if (isNew) {
      await recordAuthEvent(sql, { type: "role_granted", userId: user.id, meta: { role: "passenger" }, at: now });
    }
    await recordAuthEvent(sql, {
      type: "otp_verified",
      userId: user.id,
      phoneMasked: maskPhone(phone),
      request: ctx,
      at: now,
    });
    return this.startSession(user, isNew, ctx, "login", { method: "otp" });
  }

  /** Dev: полноценная сессия без OTP (кнопки быстрого входа). Каждый вызов — событие dev_login. */
  async loginAs(userId: string, ctx: RequestContext): Promise<IssuedLogin> {
    const user = await findUserById(this.deps.sql, userId);
    if (!user) throw new DomainError("NOT_FOUND", "Пользователь не найден", 404);
    if (user.status !== "active") throw new DomainError("USER_BLOCKED", "Аккаунт заблокирован", 403);
    return this.startSession(user, false, ctx, "dev_login", { method: "dev" });
  }

  private async startSession(
    user: UserRecord,
    isNew: boolean,
    ctx: RequestContext,
    eventType: "login" | "dev_login",
    meta: Record<string, unknown>,
  ): Promise<IssuedLogin> {
    const { sql } = this.deps;
    const now = this.deps.clock.now();
    const sessionId = newId();
    const absoluteExpiresAt = new Date(now.getTime() + SESSION_MAX_DAYS * DAY_MS);
    const refreshToken = generateRefreshToken();
    const refreshExpiresAt = new Date(Math.min(now.getTime() + REFRESH_TTL_DAYS * DAY_MS, absoluteExpiresAt.getTime()));

    await sql.begin(async (tx) => {
      const q = tx as unknown as typeof sql;
      await insertSession(q, {
        id: sessionId,
        userId: user.id,
        deviceName: ctx.deviceName,
        userAgent: ctx.userAgent?.slice(0, 300) ?? null,
        ip: ctx.ip,
        now,
        absoluteExpiresAt,
      });
      await insertRefreshToken(q, {
        id: newId(),
        sessionId,
        tokenHash: sha256(refreshToken),
        parentId: null,
        now,
        expiresAt: refreshExpiresAt,
      });
    });
    await recordAuthEvent(sql, {
      type: eventType,
      userId: user.id,
      meta: { ...meta, sessionId },
      request: ctx,
      at: now,
    });

    const access = await issueAccessToken(
      this.deps.jwtKeys,
      { userId: user.id, sessionId, roles: user.roles },
      now,
      this.deps.config.auth.accessTtlS,
    );
    return {
      response: {
        accessToken: access.token,
        accessTokenExpiresAt: access.expiresAt.toISOString(),
        user: { ...toPublicUser(user), isNew },
        session: { id: sessionId },
      },
      refreshToken,
      refreshExpiresAt,
    };
  }

  // --- Refresh: ротация и обнаружение кражи ---

  private async isGraceEnabled(): Promise<boolean> {
    if (this.deps.config.auth.refreshGraceS <= 0) return false;
    try {
      const flag = await getFlag(this.deps.sql, "auth.refresh_grace");
      return flag ? flag.enabled : true;
    } catch {
      return true;
    }
  }

  async refresh(refreshToken: string | undefined, ctx: RequestMeta): Promise<RefreshOutcome> {
    if (!refreshToken) throw new DomainError("REFRESH_INVALID", "Нет refresh-токена — войдите заново", 401);
    const { sql } = this.deps;
    const now = this.deps.clock.now();
    const graceEnabled = await this.isGraceEnabled();
    const graceMs = this.deps.config.auth.refreshGraceS * 1000;

    type TxResult =
      | { kind: "rotated"; userId: string; sessionId: string; newToken: string; expiresAt: Date }
      | { kind: "grace"; userId: string; sessionId: string }
      | { kind: "reuse"; userId: string; sessionId: string }
      | { kind: "revoked" }
      | { kind: "invalid" };

    const result = await sql.begin(async (tx): Promise<TxResult> => {
      const q = tx as unknown as typeof sql;
      const row = await findRefreshForUpdate(q, sha256(refreshToken));
      if (!row) return { kind: "invalid" };
      if (row.sessionRevokedAt || row.revokedAt) return { kind: "revoked" };
      if (row.sessionAbsoluteExpiresAt <= now || row.expiresAt <= now) return { kind: "invalid" };

      if (row.usedAt) {
        const sinceUseMs = now.getTime() - row.usedAt.getTime();
        // Гонка вкладок одного origin: токен погашен соседней вкладкой только что — это не кража
        if (graceEnabled && sinceUseMs <= graceMs) {
          await touchSession(q, row.sessionId, now);
          return { kind: "grace", userId: row.userId, sessionId: row.sessionId };
        }
        // Повторно предъявлен погашенный токен: копия есть у кого-то ещё (вора или жертвы)
        return { kind: "reuse", userId: row.userId, sessionId: row.sessionId };
      }

      const newToken = generateRefreshToken();
      const expiresAt = new Date(
        Math.min(now.getTime() + REFRESH_TTL_DAYS * DAY_MS, row.sessionAbsoluteExpiresAt.getTime()),
      );
      const used = await markRefreshUsed(q, row.tokenId, now);
      if (!used) return { kind: "revoked" };
      await insertRefreshToken(q, {
        id: newId(),
        sessionId: row.sessionId,
        tokenHash: sha256(newToken),
        parentId: row.tokenId,
        now,
        expiresAt,
      });
      await touchSession(q, row.sessionId, now);
      return { kind: "rotated", userId: row.userId, sessionId: row.sessionId, newToken, expiresAt };
    });

    if (result.kind === "invalid") {
      throw new DomainError("REFRESH_INVALID", "Сессия истекла — войдите заново", 401);
    }
    if (result.kind === "revoked") {
      throw new DomainError("SESSION_REVOKED", "Сессия завершена — войдите заново", 401);
    }
    if (result.kind === "reuse") {
      // Отзываем ВСЮ сессию (всё семейство токенов): вор теряет доступ, настоящий пользователь войдёт заново
      await revokeSession(sql, result.sessionId, "reuse_detected", now);
      await denySessions(this.deps.redis, [result.sessionId], this.denylistTtlS);
      await this.emitSessionsRevoked([result.sessionId], "reuse_detected");
      await recordAuthEvent(sql, {
        type: "refresh_reuse_detected",
        userId: result.userId,
        meta: { sessionId: result.sessionId },
        request: ctx,
        at: now,
      });
      this.deps.log.warn(
        { userId: result.userId, sessionId: result.sessionId },
        "повторное использование refresh — сессия отозвана",
      );
      throw new DomainError("REFRESH_REUSED", "Обнаружено повторное использование токена — войдите заново", 401);
    }

    const user = await findUserById(sql, result.userId);
    if (user?.status !== "active") {
      await revokeSession(sql, result.sessionId, "admin_block", now);
      throw new DomainError("SESSION_REVOKED", "Аккаунт заблокирован — сессия завершена", 401);
    }
    if (result.kind === "rotated") {
      await recordAuthEvent(sql, {
        type: "refresh",
        userId: user.id,
        meta: { sessionId: result.sessionId },
        request: ctx,
        at: now,
      });
    }

    const access = await issueAccessToken(
      this.deps.jwtKeys,
      { userId: user.id, sessionId: result.sessionId, roles: user.roles },
      now,
      this.deps.config.auth.accessTtlS,
    );
    return {
      response: {
        accessToken: access.token,
        accessTokenExpiresAt: access.expiresAt.toISOString(),
        user: toPublicUser(user),
        session: { id: result.sessionId },
      },
      refreshToken: result.kind === "rotated" ? result.newToken : null,
      refreshExpiresAt: result.kind === "rotated" ? result.expiresAt : null,
    };
  }

  // --- Выход и отзыв сессий ---

  /** Выход: отзываем сессию по cookie (работает, даже если access уже истёк) и кладём sid в denylist. */
  async logout(refreshToken: string | undefined, ctx: RequestMeta): Promise<void> {
    if (!refreshToken) return;
    const { sql } = this.deps;
    const now = this.deps.clock.now();
    const sessionId = await sql.begin(async (tx) => {
      const row = await findRefreshForUpdate(tx as unknown as typeof sql, sha256(refreshToken));
      return row ? { sessionId: row.sessionId, userId: row.userId } : null;
    });
    if (!sessionId) return;
    await this.revokeSessions([sessionId.sessionId], "logout");
    await recordAuthEvent(sql, {
      type: "logout",
      userId: sessionId.userId,
      meta: { sessionId: sessionId.sessionId },
      request: ctx,
      at: now,
    });
  }

  private async revokeSessions(sessionIds: string[], reason: RevokeReason): Promise<number> {
    const now = this.deps.clock.now();
    let revoked = 0;
    for (const id of sessionIds) {
      if (await revokeSession(this.deps.sql, id, reason, now)) revoked++;
    }
    await denySessions(this.deps.redis, sessionIds, this.denylistTtlS);
    await this.emitSessionsRevoked(sessionIds, reason);
    return revoked;
  }

  /** «Выйти на этом устройстве» из списка «Мои устройства». Чужая сессия → 404 (не подтверждаем её существование). */
  async revokeOwnSession(actor: AuthUser, sessionId: string, ctx: RequestMeta): Promise<void> {
    const owner = await findSessionOwner(this.deps.sql, sessionId);
    if (owner !== actor.id) throw new DomainError("NOT_FOUND", "Сессия не найдена", 404);
    await this.revokeSessions([sessionId], "user_revoked");
    await recordAuthEvent(this.deps.sql, {
      type: "session_revoked",
      userId: actor.id,
      meta: { sessionId, by: "user" },
      request: ctx,
      at: this.deps.clock.now(),
    });
  }

  async revokeOtherSessions(actor: AuthUser, ctx: RequestMeta): Promise<number> {
    const now = this.deps.clock.now();
    const ids = await revokeUserSessions(this.deps.sql, {
      userId: actor.id,
      reason: "user_revoked",
      now,
      exceptSessionId: actor.sid,
    });
    await denySessions(this.deps.redis, ids, this.denylistTtlS);
    await this.emitSessionsRevoked(ids, "user_revoked");
    if (ids.length > 0) {
      await recordAuthEvent(this.deps.sql, {
        type: "session_revoked",
        userId: actor.id,
        meta: { sessionIds: ids, by: "user", scope: "others" },
        request: ctx,
        at: now,
      });
    }
    return ids.length;
  }

  /** Блокировка админом: статус blocked + отзыв ВСЕХ сессий + denylist (вкладки вылетят на следующем запросе). */
  async revokeAllForBlockedUser(userId: string): Promise<number> {
    const ids = await revokeUserSessions(this.deps.sql, { userId, reason: "admin_block", now: this.deps.clock.now() });
    await denySessions(this.deps.redis, ids, this.denylistTtlS);
    await this.emitSessionsRevoked(ids, "admin_block");
    return ids.length;
  }

  async blockUser(admin: AuthUser, userId: string, reason: string, ctx: RequestMeta): Promise<AdminBlockResponse> {
    if (userId === admin.id) throw new DomainError("VALIDATION_FAILED", "Нельзя заблокировать самого себя", 400);
    const now = this.deps.clock.now();
    const ok = await setUserStatus(this.deps.sql, { userId, status: "blocked", reason, now });
    if (!ok) throw new DomainError("NOT_FOUND", "Пользователь не найден", 404);
    const revokedSessions = await this.revokeAllForBlockedUser(userId);
    await recordAuthEvent(this.deps.sql, {
      type: "user_blocked",
      userId,
      meta: { by: admin.id, reason, revokedSessions },
      request: ctx,
      at: now,
    });
    return { userId, status: "blocked", revokedSessions };
  }

  async unblockUser(admin: AuthUser, userId: string, ctx: RequestMeta): Promise<AdminBlockResponse> {
    const now = this.deps.clock.now();
    const ok = await setUserStatus(this.deps.sql, { userId, status: "active", reason: null, now });
    if (!ok) throw new DomainError("NOT_FOUND", "Пользователь не найден", 404);
    await recordAuthEvent(this.deps.sql, {
      type: "user_unblocked",
      userId,
      meta: { by: admin.id },
      request: ctx,
      at: now,
    });
    return { userId, status: "active", revokedSessions: 0 };
  }

  // --- Проверка access-токена на каждом запросе ---

  async authenticateWithExpiry(token: string): Promise<{ user: AuthUser; expiresAt: Date }> {
    const detailed = await verifyAccessTokenDetailed(this.deps.jwtKeys, token, this.deps.clock.now());
    if (await isSessionDenied(this.deps, detailed.user.sid)) {
      throw new DomainError("SESSION_REVOKED", "Сессия завершена — войдите заново", 401);
    }
    return detailed;
  }

  async authenticate(token: string): Promise<AuthUser> {
    const { user } = await this.authenticateWithExpiry(token);
    return user;
  }

  publicUser(user: UserRecord): PublicUser {
    return toPublicUser(user);
  }
}
