import {
  AuthTokenResponse,
  ErrorEnvelope,
  MeResponse,
  OtpRequestResponse,
  RefreshResponse,
  SessionList,
} from "@taxi/contracts";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import { bearerFor, buildApp, closeTestDeps, createTestDeps } from "../../test/helpers";
import { JWT_AUDIENCE, JWT_ISSUER } from "./access-token";
import { otpCooldownKey, otpDailyKey } from "./auth.service";
import { revokedSidKey } from "./denylist";
import { MemorySmsSender } from "./sms";

const ADMIN = "019ac000-0000-7000-8000-000000000301";
/** Номера тестовых пользователей: +998 90 7xx xx xx — удаляются после тестов */
const TEST_PHONE_PREFIX = "+998907";
let phoneSeq = Math.floor(Math.random() * 900_000);
const newPhone = () => `${TEST_PHONE_PREFIX}${String(phoneSeq++ % 1_000_000).padStart(6, "0")}`;

type App = Awaited<ReturnType<typeof buildApp>>;
type Cookie = {
  name: string;
  value: string;
  httpOnly?: boolean;
  sameSite?: string;
  path?: string;
  maxAge?: number;
  secure?: boolean;
};

const refreshCookieOf = (res: { cookies: Cookie[] }) => res.cookies.find((c) => c.name === "refresh");
const errCode = (res: { json(): unknown }) => ErrorEnvelope.parse(res.json()).error.code;

describe("Фаза 4: вход по телефону, сессии, ротация refresh и отзыв", () => {
  let deps: AppDeps;
  let app: App;
  let clock: FixedClock;
  const sms = new MemorySmsSender();

  const resetIpLimits = async () => {
    const minute = Math.floor(clock.now().getTime() / 60_000);
    await deps.redis.del("rl:tb:otp-ip:127.0.0.1", `rl:global:sms:${minute}`);
  };

  /** TTL в Redis идёт по ЧАСАМ REDIS, а не по FixedClock: «перемотать» минуту ожидания можно только удалив ключ */
  const skipCooldown = (phone: string) => deps.redis.del(otpCooldownKey(phone));

  async function requestOtp(phone: string) {
    return app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone } });
  }

  /** Полный вход: запрос кода → «SMS» → проверка. Возвращает ответ и refresh-cookie. */
  async function login(phone: string) {
    const req = await requestOtp(phone);
    expect(req.statusCode).toBe(202);
    const { otpRequestId } = OtpRequestResponse.parse(req.json());
    const code = sms.lastCodeFor(phone);
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { otpRequestId, code } });
    expect(res.statusCode).toBe(200);
    const body = AuthTokenResponse.parse(res.json());
    const cookie = refreshCookieOf(res as never);
    if (!cookie) throw new Error("нет refresh-cookie");
    return { body, cookie: cookie.value, bearer: { authorization: `Bearer ${body.accessToken}` } };
  }

  const refresh = (cookie: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: "/api/v1/auth/refresh", payload: {}, cookies: { refresh: cookie }, headers });

  beforeAll(async () => {
    clock = new FixedClock(new Date("2026-12-15T06:00:00.000Z"));
    deps = await createTestDeps({ clock, sms });
    app = await buildApp(deps);
    await app.ready();
  });

  beforeEach(resetIpLimits);

  afterAll(async () => {
    await deps.sql`delete from identity.users where phone_e164 like ${`${TEST_PHONE_PREFIX}%`}`;
    await app.close();
    await closeTestDeps(deps);
  });

  it("OTP: код приходит «по SMS», вход создаёт пассажира, refresh — в httpOnly-cookie", async () => {
    const phone = newPhone();
    const req = await requestOtp(
      phone.replace("+998", "+998 ").replace(/(\d{2})(\d{3})(\d{2})(\d{2})$/, "$1 $2 $3 $4"),
    );
    expect(req.statusCode).toBe(202);
    const otp = OtpRequestResponse.parse(req.json());
    expect(otp.codeLength).toBe(6);
    expect(new Date(otp.expiresAt).getTime() - clock.now().getTime()).toBe(300_000);
    // В Redis лежит только HMAC кода, не сам код
    const stored = await deps.redis.hgetall(`auth:otp:${otp.otpRequestId}`);
    expect(stored.phone).toBe(phone);
    expect(stored.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(sms.lastCodeFor(phone) as string);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/otp/verify",
      payload: { otpRequestId: otp.otpRequestId, code: sms.lastCodeFor(phone) },
      headers: { "user-agent": "Mozilla/5.0 Chrome/140.0", host: "passenger.localhost:5173" },
    });
    expect(res.statusCode).toBe(200);
    const body = AuthTokenResponse.parse(res.json());
    expect(body.user.isNew).toBe(true);
    expect(body.user.roles).toEqual(["passenger"]);
    expect(body.user.phoneMasked).toBe(`+998 ** ***-${phone.slice(-4, -2)}-${phone.slice(-2)}`);

    const cookie = refreshCookieOf(res as never) as Cookie;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe("Strict");
    expect(cookie.path).toBe("/api/v1/auth");
    expect(cookie.maxAge).toBe(2_592_000);
    expect(cookie.secure).toBe(deps.config.auth.cookieSecure);

    const me = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${body.accessToken}` },
    });
    expect(me.statusCode).toBe(200);
    expect(MeResponse.parse(me.json())).toMatchObject({ id: body.user.id, roles: ["passenger"], driverProfile: null });

    const sessions = SessionList.parse(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/me/sessions",
          headers: { authorization: `Bearer ${body.accessToken}` },
        })
      ).json(),
    );
    expect(sessions.items).toHaveLength(1);
    expect(sessions.items[0]).toMatchObject({ current: true, deviceName: "Chrome · passenger.localhost" });

    // Повторный вход того же номера — уже не новый пользователь
    await skipCooldown(phone);
    const again = await login(phone);
    expect(again.body.user.isNew).toBe(false);
    expect(again.body.user.id).toBe(body.user.id);
  });

  it("неверный номер → 400 PHONE_INVALID; ответ на запрос кода не выдаёт, зарегистрирован ли номер", async () => {
    const bad = await requestOtp("12345");
    expect(bad.statusCode).toBe(400);
    expect(errCode(bad)).toBe("PHONE_INVALID");

    await deps.redis.del(
      otpCooldownKey("+998900000101"),
      otpDailyKey("+998900000101", clock.now().toISOString().slice(0, 10).replace(/-/g, "")),
    );
    const known = await requestOtp("+998900000101"); // сидированный пассажир
    const unknown = await requestOtp(newPhone());
    expect(known.statusCode).toBe(202);
    expect(unknown.statusCode).toBe(202);
    expect(Object.keys(known.json()).sort()).toEqual(Object.keys(unknown.json()).sort());
    await deps.redis.del(otpCooldownKey("+998900000101"));
  });

  it("повторный запрос раньше 60 с → 429 OTP_RESEND_TOO_EARLY с Retry-After; суточный лимит → OTP_DAILY_LIMIT", async () => {
    const phone = newPhone();
    expect((await requestOtp(phone)).statusCode).toBe(202);
    clock.advance(20_000);
    const early = await requestOtp(phone);
    expect(early.statusCode).toBe(429);
    expect(errCode(early)).toBe("OTP_RESEND_TOO_EARLY");
    expect(Number(early.headers["retry-after"])).toBeGreaterThan(0);
    expect(ErrorEnvelope.parse(early.json()).error.details).toHaveProperty("resendAvailableAt");

    const limited = newPhone();
    await deps.redis.set(otpDailyKey(limited, "20261215"), "10", "EX", 3600);
    const daily = await requestOtp(limited);
    expect(daily.statusCode).toBe(429);
    expect(errCode(daily)).toBe("OTP_DAILY_LIMIT");
  });

  it("неверный код: attemptsLeft убывает, на 5-й ошибке код сгорает (429), верный после этого → 410", async () => {
    const phone = newPhone();
    const { otpRequestId } = OtpRequestResponse.parse((await requestOtp(phone)).json());
    const right = sms.lastCodeFor(phone) as string;
    const wrong = right === "000000" ? "111111" : "000000";
    const verify = (code: string) =>
      app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { otpRequestId, code } });

    const first = await verify(wrong);
    expect(first.statusCode).toBe(400);
    expect(ErrorEnvelope.parse(first.json()).error).toMatchObject({
      code: "OTP_INVALID",
      details: { attemptsLeft: 4 },
    });
    for (let i = 0; i < 3; i++) expect((await verify(wrong)).statusCode).toBe(400);
    const fifth = await verify(wrong);
    expect(fifth.statusCode).toBe(429);
    expect(errCode(fifth)).toBe("OTP_TOO_MANY_ATTEMPTS");
    const late = await verify(right);
    expect(late.statusCode).toBe(410);
    expect(errCode(late)).toBe("OTP_EXPIRED");
  });

  it("гонка: два параллельных verify одного кода — успех ровно один", async () => {
    const phone = newPhone();
    const { otpRequestId } = OtpRequestResponse.parse((await requestOtp(phone)).json());
    const code = sms.lastCodeFor(phone);
    const results = await Promise.all(
      [0, 1].map(() => app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { otpRequestId, code } })),
    );
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses[0]).toBe(200);
    expect([409, 410]).toContain(statuses[1]);
  });

  it("гонка первого входа: два кода одного нового номера параллельно → один пользователь и одна роль", async () => {
    const phone = newPhone();
    const a = OtpRequestResponse.parse((await requestOtp(phone)).json());
    const codeA = sms.lastCodeFor(phone);
    await deps.redis.del(otpCooldownKey(phone));
    const b = OtpRequestResponse.parse((await requestOtp(phone)).json());
    const codeB = sms.lastCodeFor(phone);
    const [ra, rb] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/auth/otp/verify",
        payload: { otpRequestId: a.otpRequestId, code: codeA },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/auth/otp/verify",
        payload: { otpRequestId: b.otpRequestId, code: codeB },
      }),
    ]);
    expect([ra.statusCode, rb.statusCode]).toEqual([200, 200]);
    const ids = [AuthTokenResponse.parse(ra.json()).user.id, AuthTokenResponse.parse(rb.json()).user.id];
    expect(ids[0]).toBe(ids[1]);
    const [row] = await deps.sql<{ users: number; roles: number }[]>`
      select (select count(*)::int from identity.users where phone_e164 = ${phone}) as users,
             (select count(*)::int from identity.user_roles where user_id = ${ids[0] as string}::uuid) as roles
    `;
    expect(row).toEqual({ users: 1, roles: 1 });
  });

  it("refresh: ротация выдаёт новый cookie; повтор старого после окна терпимости = кража → вся сессия отозвана", async () => {
    const { cookie: c1, bearer } = await login(newPhone());
    const r1 = await refresh(c1);
    expect(r1.statusCode).toBe(200);
    RefreshResponse.parse(r1.json());
    const c2 = refreshCookieOf(r1 as never)?.value as string;
    expect(c2).toBeTruthy();
    expect(c2).not.toBe(c1);

    clock.advance(11_000); // за пределами окна терпимости (10 с)
    const reused = await refresh(c1);
    expect(reused.statusCode).toBe(401);
    expect(errCode(reused)).toBe("REFRESH_REUSED");
    expect(refreshCookieOf(reused as never)?.value).toBe(""); // cookie стёрт

    // Вор (или жертва) с новым токеном тоже выброшен, access-токен этой сессии — в denylist
    const victim = await refresh(c2);
    expect(errCode(victim)).toBe("SESSION_REVOKED");
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer });
    expect(me.statusCode).toBe(401);
    expect(errCode(me)).toBe("SESSION_REVOKED");

    const [events] = await deps.sql<{ n: number }[]>`
      select count(*)::int as n from identity.auth_events
      where type = 'refresh_reuse_detected' and created_at = ${clock.now()}
    `;
    expect(events?.n).toBeGreaterThanOrEqual(1);
  });

  it("refresh: две вкладки с одним cookie в окне 10 с — не кража, вторая получает access без нового cookie", async () => {
    const { cookie } = await login(newPhone());
    const first = await refresh(cookie);
    expect(first.statusCode).toBe(200);
    clock.advance(3_000);
    const second = await refresh(cookie);
    expect(second.statusCode).toBe(200);
    expect(refreshCookieOf(second as never)).toBeUndefined();
    expect(RefreshResponse.parse(second.json()).session.id).toBe(RefreshResponse.parse(first.json()).session.id);
  });

  it("refresh защищён от CSRF: нужен JSON и разрешённый Origin; мусорный cookie → REFRESH_INVALID", async () => {
    const { cookie } = await login(newPhone());
    const form = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: "a=1",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      cookies: { refresh: cookie },
    });
    expect(form.statusCode).toBe(415);
    const evil = await refresh(cookie, { origin: "https://evil.example" });
    expect(evil.statusCode).toBe(403);
    const ok = await refresh(cookie, { origin: "http://driver.localhost:5173" });
    expect(ok.statusCode).toBe(200);
    const garbage = await refresh("not-a-real-token");
    expect(errCode(garbage)).toBe("REFRESH_INVALID");
    const none = await app.inject({ method: "POST", url: "/api/v1/auth/refresh", payload: {} });
    expect(errCode(none)).toBe("REFRESH_INVALID");
  });

  it("logout: 204, cookie стёрт, access этой сессии сразу перестаёт работать (denylist), refresh — тоже", async () => {
    const { cookie, body, bearer } = await login(newPhone());
    const out = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      payload: {},
      cookies: { refresh: cookie },
    });
    expect(out.statusCode).toBe(204);
    const cleared = refreshCookieOf(out as never);
    expect(cleared?.value).toBe("");
    expect(await deps.redis.ttl(revokedSidKey(body.session.id))).toBeGreaterThan(900);

    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer });
    expect(errCode(me)).toBe("SESSION_REVOKED");
    expect(errCode(await refresh(cookie))).toBe("SESSION_REVOKED");
  });

  it("«Мои устройства»: выйти на остальных; чужую сессию удалить нельзя (404)", async () => {
    const phone = newPhone();
    const laptop = await login(phone);
    await skipCooldown(phone);
    const phoneTab = await login(phone);

    const list = SessionList.parse(
      (await app.inject({ method: "GET", url: "/api/v1/me/sessions", headers: laptop.bearer })).json(),
    );
    expect(list.items).toHaveLength(2);
    expect(list.items.filter((s) => s.current)).toHaveLength(1);

    const stranger = await login(newPhone());
    const foreign = await app.inject({
      method: "DELETE",
      url: `/api/v1/me/sessions/${laptop.body.session.id}`,
      headers: stranger.bearer,
    });
    expect(foreign.statusCode).toBe(404);

    const others = await app.inject({
      method: "POST",
      url: "/api/v1/me/sessions/revoke-others",
      headers: laptop.bearer,
    });
    expect(others.json()).toEqual({ revoked: 1 });
    expect(errCode(await app.inject({ method: "GET", url: "/api/v1/me", headers: phoneTab.bearer }))).toBe(
      "SESSION_REVOKED",
    );
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: laptop.bearer })).statusCode).toBe(200);
  });

  it("роли перечитываются из БД при refresh: выданная роль появляется в новом токене", async () => {
    const { cookie, body } = await login(newPhone());
    await deps.sql`insert into identity.user_roles (user_id, role, granted_at) values (${body.user.id}::uuid, 'driver', ${clock.now()})`;
    const r = RefreshResponse.parse((await refresh(cookie)).json());
    expect(r.user.roles).toEqual(["passenger", "driver"]);
    const payload = JSON.parse(Buffer.from(r.accessToken.split(".")[1] as string, "base64url").toString());
    expect(payload.roles).toEqual(["passenger", "driver"]);
  });

  it("блокировка админом: сессии отозваны сразу, новый вход → 403 USER_BLOCKED; разблокировка возвращает доступ", async () => {
    const phone = newPhone();
    const user = await login(phone);
    const admin = await bearerFor(app, ADMIN);
    const block = await app.inject({
      method: "POST",
      url: `/api/v1/admin/users/${user.body.user.id}/block`,
      headers: admin,
      payload: { reason: "Подозрение на мошенничество" },
    });
    expect(block.statusCode).toBe(200);
    expect(block.json()).toMatchObject({ status: "blocked", revokedSessions: 1 });
    expect(errCode(await app.inject({ method: "GET", url: "/api/v1/me", headers: user.bearer }))).toBe(
      "SESSION_REVOKED",
    );

    await skipCooldown(phone);
    const { otpRequestId } = OtpRequestResponse.parse((await requestOtp(phone)).json());
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/auth/otp/verify",
      payload: { otpRequestId, code: sms.lastCodeFor(phone) },
    });
    expect(denied.statusCode).toBe(403);
    expect(errCode(denied)).toBe("USER_BLOCKED");

    const unblock = await app.inject({
      method: "POST",
      url: `/api/v1/admin/users/${user.body.user.id}/unblock`,
      headers: admin,
    });
    expect(unblock.json()).toMatchObject({ status: "active" });
  });

  it("Bearer: нет заголовка → TOKEN_MISSING, мусор → TOKEN_INVALID; пассажир в админке → 403 (BFLA)", async () => {
    const none = await app.inject({ method: "GET", url: "/api/v1/me" });
    expect(errCode(none)).toBe("TOKEN_MISSING");
    const junk = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: "Bearer abc.def.ghi" },
    });
    expect(errCode(junk)).toBe("TOKEN_INVALID");

    const { bearer } = await login(newPhone());
    const admin = await app.inject({ method: "GET", url: "/api/v1/admin/drivers", headers: bearer });
    expect(admin.statusCode).toBe(403);
    expect(errCode(admin)).toBe("FORBIDDEN");
    const anonymous = await app.inject({ method: "GET", url: "/api/v1/admin/drivers" });
    expect(anonymous.statusCode).toBe(401);
  });

  it("JWKS: access-токен проверяется публичным ключом сервера (как это сделает симулятор)", async () => {
    const jwksRes = await app.inject({ method: "GET", url: "/.well-known/jwks.json" });
    expect(jwksRes.statusCode).toBe(200);
    const { body } = await login(newPhone());
    const { payload, protectedHeader } = await jwtVerify(body.accessToken, createLocalJWKSet(jwksRes.json()), {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      currentDate: clock.now(),
    });
    expect(protectedHeader.alg).toBe("EdDSA");
    expect(payload.sub).toBe(body.user.id);
    expect(payload.sid).toBe(body.session.id);
  });

  it("журнал безопасности: запрос кода, проверка и вход записаны, без полного телефона", async () => {
    const phone = newPhone();
    const { body } = await login(phone);
    const rows = await deps.sql<{ type: string; phone_masked: string | null }[]>`
      select type, phone_masked from identity.auth_events
      where user_id = ${body.user.id}::uuid or phone_masked = ${`+998 ** ***-${phone.slice(-4, -2)}-${phone.slice(-2)}`}
    `;
    const types = rows.map((r) => r.type);
    expect(types).toEqual(expect.arrayContaining(["otp_requested", "otp_verified", "login", "role_granted"]));
    expect(JSON.stringify(rows)).not.toContain(phone);
  });
});
