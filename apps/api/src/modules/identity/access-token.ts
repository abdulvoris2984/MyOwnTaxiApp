import type { UserRole } from "@taxi/contracts";
import { errors as joseErrors, jwtVerify, SignJWT } from "jose";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import type { JwtKeyStore } from "./jwt-keys";

export const JWT_ISSUER = "taxi-api";
export const JWT_AUDIENCE = "taxi-web";
/** Допуск на расхождение часов клиента/сервиса и API, секунд. */
const CLOCK_TOLERANCE_S = 30;

/** Кто делает запрос: всё, что сервисам нужно знать о пользователе (ADR 0020). */
export type AuthUser = {
  id: string;
  roles: UserRole[];
  /** id сессии (claim sid) — по нему работают выход и denylist */
  sid: string;
};

export type IssuedAccessToken = { token: string; expiresAt: Date };

/**
 * Подписать access-токен EdDSA (Ed25519). В payload нет ничего секретного: JWT — это base64url,
 * его может прочитать кто угодно; подпись лишь гарантирует, что токен выпустил наш API.
 */
export async function issueAccessToken(
  keys: JwtKeyStore,
  claims: { userId: string; sessionId: string; roles: UserRole[] },
  now: Date,
  ttlS: number,
): Promise<IssuedAccessToken> {
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + ttlS;
  const token = await new SignJWT({ sid: claims.sessionId, roles: claims.roles })
    .setProtectedHeader({ alg: "EdDSA", kid: keys.active.kid, typ: "JWT" })
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setSubject(claims.userId)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setJti(newId())
    .sign(keys.active.privateKey);
  return { token, expiresAt: new Date(exp * 1000) };
}

const ROLE_SET = new Set<string>(["passenger", "driver", "admin"]);

/**
 * Проверка access-токена:
 * - белый список алгоритмов ['EdDSA'] — защита от «alg: none» и подмены алгоритма (algorithm confusion);
 * - ключ выбирается по kid из НАШЕГО набора; неизвестный kid → токен невалиден;
 * - iss, aud и exp (с допуском 30 с); текущее время берётся из Clock, а не из Date.now().
 */
export async function verifyAccessTokenDetailed(
  keys: JwtKeyStore,
  token: string,
  now: Date,
): Promise<{ user: AuthUser; expiresAt: Date }> {
  try {
    const { payload } = await jwtVerify(
      token,
      (header) => {
        const key = header.kid ? keys.get(header.kid) : undefined;
        if (!key) throw new joseErrors.JWKSNoMatchingKey();
        return key.publicKey;
      },
      {
        algorithms: ["EdDSA"],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        clockTolerance: CLOCK_TOLERANCE_S,
        currentDate: now,
        requiredClaims: ["sub", "exp", "iat"],
      },
    );
    const roles = Array.isArray(payload.roles)
      ? payload.roles.filter((r): r is UserRole => ROLE_SET.has(String(r)))
      : [];
    if (typeof payload.sub !== "string" || typeof payload.sid !== "string" || typeof payload.exp !== "number") {
      throw new DomainError("TOKEN_INVALID", "В токене нет sub, sid или exp", 401);
    }
    return {
      user: { id: payload.sub, sid: payload.sid, roles },
      expiresAt: new Date(payload.exp * 1000),
    };
  } catch (err) {
    if (err instanceof DomainError) throw err;
    if (err instanceof joseErrors.JWTExpired) {
      throw new DomainError("TOKEN_EXPIRED", "Срок действия access-токена истёк", 401);
    }
    throw new DomainError("TOKEN_INVALID", "Access-токен недействителен", 401);
  }
}

export async function verifyAccessToken(keys: JwtKeyStore, token: string, now: Date): Promise<AuthUser> {
  const { user } = await verifyAccessTokenDetailed(keys, token, now);
  return user;
}
