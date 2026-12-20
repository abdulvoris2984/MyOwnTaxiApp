import { createHmac, timingSafeEqual } from "node:crypto";
import type { PaymentStatus } from "@taxi/contracts";

const WEBHOOK_TOLERANCE_S = 300; // ±5 минут защита от replay-атаки

/**
 * Подпись вебхука Mock PSP в формате `t=<unix>,v1=<hex>`,
 * где `v1 = HMAC-SHA256(secret, t + "." + rawBody)` (§10.1-D).
 */
export function signMockPspWebhook(rawBody: string | Buffer, secret: string, timestampS: number): string {
  const payload = Buffer.concat([
    Buffer.from(`${timestampS}.`, "utf8"),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8"),
  ]);
  const sig = createHmac("sha256", secret).update(payload).digest("hex");
  return `t=${timestampS},v1=${sig}`;
}

export function verifyMockPspWebhook(
  rawBody: Buffer,
  headerValue: string | undefined,
  secret: string,
  nowUnixS: number,
): { ok: true; timestampS: number } | { ok: false; reason: string } {
  if (!headerValue) return { ok: false, reason: "MISSING_SIGNATURE" };

  const parts = Object.fromEntries(
    headerValue.split(",").map((kv) => {
      const [k, ...rest] = kv.trim().split("=");
      return [k ?? "", rest.join("=")];
    }),
  );

  const tNum = Number(parts.t);
  const v1 = parts.v1 ?? "";
  if (!Number.isFinite(tNum) || !/^[a-f0-9]{64}$/i.test(v1)) {
    return { ok: false, reason: "MALFORMED_SIGNATURE" };
  }

  if (Math.abs(nowUnixS - tNum) > WEBHOOK_TOLERANCE_S) {
    return { ok: false, reason: "TIMESTAMP_OUT_OF_WINDOW" };
  }

  const expectedHex = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${tNum}.`, "utf8"), rawBody]))
    .digest("hex");

  const a = Buffer.from(v1, "hex");
  const b = Buffer.from(expectedHex, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "SIGNATURE_MISMATCH" };
  }

  return { ok: true, timestampS: tNum };
}

const STATUS_RANK: Record<PaymentStatus, number> = {
  created: 1,
  requires_action: 2,
  authorized: 3,
  voided: 4,
  failed: 4,
  capture_failed: 4,
  captured: 5,
  partially_refunded: 6,
  refunded: 7,
};

/**
 * Монотонность автомата платежа (против перестановки вебхуков):
 * переход «назад» (например, `authorized` после `captured`) игнорируется.
 */
export function canPaymentTransitionForward(current: PaymentStatus, next: PaymentStatus): boolean {
  if (current === next) return false;
  if (current === "refunded" || current === "voided" || current === "failed") return false;
  return STATUS_RANK[next] > STATUS_RANK[current];
}

/** Симуляция поведения тестовых карт Mock PSP по последним 4 цифрам (§10.1-C). */
export function simulateMockCardAuthorize(last4: string): {
  status: "authorized" | "requires_action" | "failed";
  failureCode: string | null;
} {
  if (last4 === "0002") return { status: "failed", failureCode: "CARD_DECLINED" };
  if (last4 === "3333") return { status: "requires_action", failureCode: null };
  return { status: "authorized", failureCode: null };
}

export function simulateMockCardCapture(last4: string): {
  ok: boolean;
  failureCode: string | null;
} {
  if (last4 === "4444") return { ok: false, failureCode: "CAPTURE_DECLINED" };
  return { ok: true, failureCode: null };
}
