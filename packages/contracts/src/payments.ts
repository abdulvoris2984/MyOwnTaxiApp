import { z } from "zod";

export const PaymentStatus = z.enum([
  "created",
  "requires_action",
  "authorized",
  "captured",
  "partially_refunded",
  "refunded",
  "voided",
  "failed",
  "capture_failed",
]);
export type PaymentStatus = z.infer<typeof PaymentStatus>;

export const FareLineDto = z.object({
  code: z.string(),
  label: z.string(),
  amountMinor: z.number().int(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type FareLineDto = z.infer<typeof FareLineDto>;

export const FinalFareResponse = z.object({
  orderId: z.uuid(),
  upfrontMinor: z.number().int().nonnegative(),
  finalMinor: z.number().int().nonnegative(),
  currency: z.string().min(3).max(4),
  policyVersion: z.number().int().positive(),
  lines: z.array(FareLineDto),
  flags: z.array(z.string()),
  computedAt: z.iso.datetime(),
});
export type FinalFareResponse = z.infer<typeof FinalFareResponse>;

export const ReceiptResponse = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  number: z.string(),
  totalMinor: z.number().int().nonnegative(),
  currency: z.string().min(3).max(4),
  lines: z.array(FareLineDto),
  paymentSummary: z.object({
    method: z.enum(["card", "cash"]),
    status: z.string(),
    cardLast4: z.string().nullable().optional(),
  }),
  createdAt: z.iso.datetime(),
});
export type ReceiptResponse = z.infer<typeof ReceiptResponse>;

export const PaymentMethodDto = z.object({
  id: z.uuid(),
  brand: z.string(),
  last4: z.string().length(4),
  expMonth: z.number().int().min(1).max(12),
  expYear: z.number().int().min(2024),
  isDefault: z.boolean(),
});
export type PaymentMethodDto = z.infer<typeof PaymentMethodDto>;

export const AddCardBody = z.object({
  brand: z.enum(["uzcard", "humo", "visa", "mastercard"]).default("visa"),
  last4: z.string().regex(/^\d{4}$/),
  expMonth: z.number().int().min(1).max(12).default(12),
  expYear: z.number().int().min(2026).max(2040).default(2030),
});
export type AddCardBody = z.infer<typeof AddCardBody>;

export const TipBody = z.object({
  amountMinor: z.number().int().min(100_000).max(10_000_000),
});
export type TipBody = z.infer<typeof TipBody>;

export const TipResponse = z.object({
  paymentId: z.uuid(),
  orderId: z.uuid(),
  amountMinor: z.number().int().positive(),
  currency: z.string(),
  status: PaymentStatus,
});
export type TipResponse = z.infer<typeof TipResponse>;

export const RatingBody = z.object({
  stars: z.number().int().min(1).max(5),
  tags: z.array(z.string().max(40)).max(6).default([]),
  comment: z.string().max(500).default(""),
});
export type RatingBody = z.infer<typeof RatingBody>;

export const RatingDto = z.object({
  orderId: z.uuid(),
  raterRole: z.enum(["passenger", "driver"]),
  stars: z.number().int().min(1).max(5),
  tags: z.array(z.string()),
  comment: z.string(),
  createdAt: z.iso.datetime(),
  rateeNewBayesAvg: z.number(),
  pairBlocked: z.boolean(),
});
export type RatingDto = z.infer<typeof RatingDto>;

export const PromoValidateBody = z.object({
  code: z.string().trim().min(2).max(40),
  fareMinor: z.number().int().nonnegative(),
});
export type PromoValidateBody = z.infer<typeof PromoValidateBody>;

export const PromoValidateResponse = z.object({
  valid: z.boolean(),
  code: z.string(),
  discountMinor: z.number().int().nonnegative(),
  payableMinor: z.number().int().nonnegative(),
  reason: z.string().nullable(),
});
export type PromoValidateResponse = z.infer<typeof PromoValidateResponse>;

export const PromoRedeemBody = z.object({
  code: z.string().trim().min(2).max(40),
  orderId: z.uuid().optional(),
  fareMinor: z.number().int().nonnegative(),
});
export type PromoRedeemBody = z.infer<typeof PromoRedeemBody>;

export const DriverCashConfirmBody = z.object({
  collected: z.boolean(),
});
export type DriverCashConfirmBody = z.infer<typeof DriverCashConfirmBody>;

export const DriverBalanceResponse = z.object({
  driverId: z.uuid(),
  currency: z.string(),
  /** Положительное число = платформа должна водителю (кредитовый остаток, переведён для UI в удобный знак). */
  availableToPayoutMinor: z.number().int(),
  /** Сырой знаковый остаток в ledger (кредит < 0, долг водителя > 0). */
  rawLedgerBalanceMinor: z.number().int(),
  canGoOnline: z.boolean(),
  rating: z.object({
    count: z.number().int().nonnegative(),
    windowAvg: z.number(),
    bayesAvg: z.number(),
  }),
});
export type DriverBalanceResponse = z.infer<typeof DriverBalanceResponse>;

export const PayoutBody = z.object({
  amountMinor: z.number().int().min(500_000),
});
export type PayoutBody = z.infer<typeof PayoutBody>;

export const PayoutDto = z.object({
  id: z.uuid(),
  driverId: z.uuid(),
  amountMinor: z.number().int().positive(),
  currency: z.string(),
  status: z.enum(["pending", "completed", "failed"]),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});
export type PayoutDto = z.infer<typeof PayoutDto>;

export const RefundBody = z.object({
  amountMinor: z.number().int().positive(),
  fault: z.enum(["platform", "driver"]),
  reason: z.string().trim().min(3).max(300),
});
export type RefundBody = z.infer<typeof RefundBody>;

export const RefundDto = z.object({
  id: z.uuid(),
  paymentId: z.uuid(),
  orderId: z.uuid(),
  amountMinor: z.number().int().positive(),
  fault: z.enum(["platform", "driver"]),
  reason: z.string(),
  status: z.enum(["succeeded", "failed"]),
  createdAt: z.iso.datetime(),
});
export type RefundDto = z.infer<typeof RefundDto>;

export const TrialBalanceResponse = z.object({
  totalMinor: z.number().int(),
  balanced: z.boolean(),
  accounts: z.array(
    z.object({
      code: z.string(),
      type: z.string(),
      currency: z.string(),
      balanceMinor: z.number().int(),
    }),
  ),
});
export type TrialBalanceResponse = z.infer<typeof TrialBalanceResponse>;

export const FinanceInvariantsResponse = z.object({
  ok: z.boolean(),
  trialBalanceMinor: z.number().int(),
  violations: z.array(z.string()),
  checkedAt: z.iso.datetime(),
});
export type FinanceInvariantsResponse = z.infer<typeof FinanceInvariantsResponse>;
