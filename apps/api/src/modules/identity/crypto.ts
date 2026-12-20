import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

/**
 * Криптографические примитивы модуля identity (ADR 0019, 0020). Только модуль Node crypto:
 * криптостойкий генератор, HMAC, SHA-256 и сравнение за постоянное время.
 */

/** Шестизначный код с ведущими нулями. randomInt — криптостойкий; Math.random предсказуем по выходам. */
export function generateOtpCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/** HMAC-SHA256 с серверным «перцем». context разделяет назначения (otp / license), чтобы хеши не пересекались. */
export function hmacSha256(pepper: string, context: string, value: string): Buffer {
  return createHmac("sha256", pepper).update(`${context}:${value}`).digest();
}

/** Refresh-токен: 32 случайных байта (256 бит энтропии) в base64url — подбор невозможен. */
export function generateRefreshToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Для случайного 256-битного секрета достаточно быстрого SHA-256: медленные хеши нужны для паролей. */
export function sha256(value: string | Buffer): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Сравнение за постоянное время: длительность не зависит от того, сколько первых байт совпало. */
export function safeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
