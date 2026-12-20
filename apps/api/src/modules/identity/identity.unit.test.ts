import { generateKeyPairSync } from "node:crypto";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { DomainError } from "../../platform/errors";
import { GPS_MARKER, jpegWithExif, pngWithText, tinyPdf } from "../../test/fixtures";
import { issueAccessToken, JWT_AUDIENCE, JWT_ISSUER, verifyAccessToken } from "./access-token";
import { detectMimeType, jpegHasExif, sanitizeDocument } from "./documents";
import { DRIVER_PROFILE_TRANSITIONS, type DriverProfileEvent, type FsmActor, transition } from "./driver-profile.fsm";
import { checkVehicleClass, localDate } from "./drivers.service";
import { isOriginAllowed } from "./http-helpers";
import { JwtKeyStore } from "./jwt-keys";
import { hasPermission } from "./permissions";
import { maskPhone, normalizePhone } from "./phone";
import { canReadDriverDocument } from "./policies";

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof DomainError ? err.code : "UNKNOWN";
  }
};

async function codeOfAsync(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err instanceof DomainError ? err.code : "UNKNOWN";
  }
}

describe("телефоны: нормализация в E.164 (регион по умолчанию — UZ)", () => {
  it.each([
    ["+998 90 123 45 67", "+998901234567"],
    ["+998 (90) 123-45-67", "+998901234567"],
    ["998901234567", "+998901234567"],
    ["90 123 45 67", "+998901234567"],
    ["901234567", "+998901234567"],
    ["+7 916 123-45-67", "+79161234567"],
  ])("%s → %s", (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each(["", "12345", "+998 12 345", "телефон", "+998 90 123 45 67 89 00"])("«%s» → null", (input) => {
    expect(normalizePhone(input)).toBeNull();
  });

  it("маска скрывает середину номера", () => {
    expect(maskPhone("+998901234567")).toBe("+998 ** ***-45-67");
    expect(maskPhone(null)).toBeNull();
  });
});

describe("конечный автомат профиля водителя", () => {
  const allowed: Array<[string, DriverProfileEvent, FsmActor, string]> = [
    ["draft", "submit", "driver", "pending_review"],
    ["pending_review", "approve", "admin", "approved"],
    ["pending_review", "reject", "admin", "rejected"],
    ["pending_review", "withdraw", "driver", "draft"],
    ["rejected", "edit", "driver", "draft"],
    ["approved", "suspend", "admin", "suspended"],
    ["approved", "suspend", "system", "suspended"],
    ["suspended", "reinstate", "admin", "approved"],
  ];
  it.each(allowed)("%s --%s(%s)--> %s", (from, event, actor, to) => {
    expect(transition(from as never, event, actor)).toBe(to);
  });

  it("все прочие пары «состояние × событие» → 409 INVALID_STATE_TRANSITION", () => {
    const events: DriverProfileEvent[] = ["submit", "withdraw", "approve", "reject", "edit", "suspend", "reinstate"];
    let rejected = 0;
    for (const from of Object.keys(DRIVER_PROFILE_TRANSITIONS)) {
      for (const event of events) {
        if (DRIVER_PROFILE_TRANSITIONS[from as never][event]) continue;
        expect(codeOf(() => transition(from as never, event, "admin"))).toBe("INVALID_STATE_TRANSITION");
        rejected++;
      }
    }
    expect(rejected).toBe(5 * 7 - 7);
  });

  it("событие доступно только своему актору: водитель не одобряет сам себя", () => {
    expect(codeOf(() => transition("pending_review", "approve", "driver"))).toBe("INVALID_STATE_TRANSITION");
    expect(codeOf(() => transition("suspended", "reinstate", "system"))).toBe("INVALID_STATE_TRANSITION");
  });
});

describe("права и объектные политики", () => {
  it("карта прав: пассажир не может проверять водителей, админ может", () => {
    expect(hasPermission(["passenger"], "quotes:create")).toBe(true);
    expect(hasPermission(["passenger"], "drivers:review")).toBe(false);
    expect(hasPermission(["passenger", "driver"], "driver:profile")).toBe(true);
    expect(hasPermission(["passenger", "admin"], "users:block")).toBe(true);
  });

  it("документ водителя читают только владелец и админ", () => {
    const doc = { driverId: "owner" };
    expect(canReadDriverDocument({ id: "owner", roles: ["driver"], sid: "s" }, doc)).toBe(true);
    expect(canReadDriverDocument({ id: "other", roles: ["driver"], sid: "s" }, doc)).toBe(false);
    expect(canReadDriverDocument({ id: "boss", roles: ["admin"], sid: "s" }, doc)).toBe(true);
  });

  it("белый список Origin поддерживает поддомены *.localhost", () => {
    const allowed = ["http://localhost:5173", "http://*.localhost:5173"];
    expect(isOriginAllowed("http://driver.localhost:5173", allowed)).toBe(true);
    expect(isOriginAllowed("http://localhost:5173", allowed)).toBe(true);
    expect(isOriginAllowed("http://evil.com", allowed)).toBe(false);
    expect(isOriginAllowed("http://driver.localhost.evil.com:5173", allowed)).toBe(false);
  });
});

describe("допуск машины к классу и местная дата", () => {
  it.each([
    ["econom", 2015, 4, null],
    ["econom", 2011, 4, "не старше 14"],
    ["comfort", 2017, 4, null],
    ["business", 2018, 4, "не старше 7"],
    ["xl", 2020, 4, "не меньше 6"],
    ["xl", 2020, 7, null],
    ["luxury", 2025, 4, "Неизвестный класс"],
  ])("%s, %i год, %i мест", (cls, year, seats, err) => {
    const result = checkVehicleClass(cls, year, seats, 2026);
    if (err === null) expect(result).toBeNull();
    else expect(result).toContain(err);
  });

  it("«сегодня» считается по Ташкенту (UTC+5)", () => {
    expect(localDate(new Date("2026-12-14T19:30:00Z"))).toBe("2026-12-15");
  });
});

describe("документы: тип по сигнатуре и вырезание метаданных", () => {
  it("определяет JPEG, PNG и PDF по первым байтам, а не по имени", () => {
    expect(detectMimeType(jpegWithExif())).toBe("image/jpeg");
    expect(detectMimeType(pngWithText())).toBe("image/png");
    expect(detectMimeType(tinyPdf())).toBe("application/pdf");
    expect(detectMimeType(Buffer.from("MZ\x90\x00 это exe", "latin1"))).toBeNull();
  });

  it("из JPEG уходят EXIF (с «GPS») и комментарии, картинка остаётся JPEG", () => {
    const dirty = jpegWithExif();
    expect(jpegHasExif(dirty)).toBe(true);
    const clean = sanitizeDocument(dirty, "image/jpeg");
    expect(jpegHasExif(clean)).toBe(false);
    expect(clean.includes(GPS_MARKER)).toBe(false);
    expect(detectMimeType(clean)).toBe("image/jpeg");
    expect(clean.length).toBeLessThan(dirty.length);
  });

  it("из PNG уходят tEXt и eXIf, IHDR/IDAT/IEND остаются", () => {
    const clean = sanitizeDocument(pngWithText(), "image/png");
    expect(clean.includes(GPS_MARKER)).toBe(false);
    for (const chunk of ["IHDR", "IDAT", "IEND"]) expect(clean.includes(chunk)).toBe(true);
  });
});

describe("access-токен: EdDSA, kid, iss/aud, срок", () => {
  const keys = JwtKeyStore.ephemeral("test-a");
  const now = new Date("2026-11-26T10:00:00Z");
  const claims = {
    userId: "019ac000-0000-7000-8000-000000000101",
    sessionId: "019ac000-0000-7000-8000-00000000aaaa",
    roles: ["passenger" as const],
  };

  it("выпущенный токен проверяется и даёт id, роли и sid", async () => {
    const { token } = await issueAccessToken(keys, claims, now, 900);
    const user = await verifyAccessToken(keys, token, now);
    expect(user).toEqual({ id: claims.userId, roles: ["passenger"], sid: claims.sessionId });
  });

  it("истёкший (с учётом допуска 30 с) → TOKEN_EXPIRED", async () => {
    const { token } = await issueAccessToken(keys, claims, now, 900);
    expect(await codeOfAsync(verifyAccessToken(keys, token, new Date(now.getTime() + 915_000)))).toBeNull();
    expect(await codeOfAsync(verifyAccessToken(keys, token, new Date(now.getTime() + 931_000)))).toBe("TOKEN_EXPIRED");
  });

  it("подменённый payload (роль admin) → TOKEN_INVALID", async () => {
    const { token } = await issueAccessToken(keys, claims, now, 900);
    const [h, p, s] = token.split(".");
    const payload = JSON.parse(Buffer.from(p as string, "base64url").toString());
    payload.roles = ["admin"];
    const forged = `${h}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${s}`;
    expect(await codeOfAsync(verifyAccessToken(keys, forged, now))).toBe("TOKEN_INVALID");
  });

  it("alg: none (без подписи) → TOKEN_INVALID", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT", kid: "test-a" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        sub: claims.userId,
        sid: claims.sessionId,
        roles: ["admin"],
        iss: JWT_ISSUER,
        aud: JWT_AUDIENCE,
        iat: 1,
        exp: 4102444800,
      }),
    ).toString("base64url");
    expect(await codeOfAsync(verifyAccessToken(keys, `${header}.${body}.`, now))).toBe("TOKEN_INVALID");
  });

  it("чужая аудитория и неизвестный kid → TOKEN_INVALID", async () => {
    const iat = Math.floor(now.getTime() / 1000);
    const wrongAud = await new SignJWT({ sid: claims.sessionId, roles: ["passenger"] })
      .setProtectedHeader({ alg: "EdDSA", kid: "test-a" })
      .setIssuer(JWT_ISSUER)
      .setAudience("other-app")
      .setSubject(claims.userId)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 900)
      .sign(keys.active.privateKey);
    expect(await codeOfAsync(verifyAccessToken(keys, wrongAud, now))).toBe("TOKEN_INVALID");

    const stranger = generateKeyPairSync("ed25519");
    const unknownKid = await new SignJWT({ sid: claims.sessionId, roles: ["admin"] })
      .setProtectedHeader({ alg: "EdDSA", kid: "attacker" })
      .setIssuer(JWT_ISSUER)
      .setAudience(JWT_AUDIENCE)
      .setSubject(claims.userId)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 900)
      .sign(stranger.privateKey);
    expect(await codeOfAsync(verifyAccessToken(keys, unknownKid, now))).toBe("TOKEN_INVALID");
  });

  it("JWKS отдаёт только публичную часть ключа", async () => {
    const jwks = await keys.jwks();
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", kid: "test-a", alg: "EdDSA", use: "sig" });
    expect(JSON.stringify(jwks)).not.toContain('"d"');
  });
});
