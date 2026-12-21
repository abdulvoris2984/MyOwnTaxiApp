import { z } from "zod";
import { LatLon } from "./common";
import { RouteBbox, RouteCandidate, SnappedEndpoint } from "./routing";
import { SurgeQuoteInfo } from "./surge";

export const BreakdownLineCode = z.enum([
  "BASE",
  "DISTANCE",
  "TIME",
  "MIN_FARE_TOPUP",
  "SURGE",
  "ZONE_SURCHARGE",
  "SUBURBAN",
  "ROUNDING",
]);
export type BreakdownLineCode = z.infer<typeof BreakdownLineCode>;

export const BreakdownLine = z.object({
  code: BreakdownLineCode,
  label: z.string().min(1),
  /** Сумма в минорных единицах валюты (тийинах для UZS, копейках для RUB). У ROUNDING может быть отрицательной. */
  amountMinor: z.number().int(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type BreakdownLine = z.infer<typeof BreakdownLine>;

export const FareBreakdown = z.object({
  lines: z.array(BreakdownLine).min(1),
  minFareApplied: z.boolean(),
  /** Инвариант: сумма amountMinor всех строк lines СТРОГО равна totalMinor. */
  totalMinor: z.number().int().nonnegative(),
});
export type FareBreakdown = z.infer<typeof FareBreakdown>;

export const QuotePointInput = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  title: z.string().trim().max(200).nullable().optional(),
});
export type QuotePointInput = z.infer<typeof QuotePointInput>;

/**
 * POST /api/v1/pricing/quotes — расчёт цены по всем активным тарифам.
 * В запросе НЕТ и никогда не будет поля цены: сервер считает и фиксирует её сам.
 */
export const CreateQuotesBody = z.object({
  pickup: QuotePointInput,
  dropoff: QuotePointInput,
  /** Какую из альтернатив маршрута выбрал пассажир ("r0" — основная, "r1"/"r2" — альтернативные) */
  routeId: z
    .string()
    .regex(/^r\d+$/)
    .default("r0"),
});
export type CreateQuotesBody = z.infer<typeof CreateQuotesBody>;

export const QuoteOption = z.object({
  vehicleClass: z.string().min(1),
  title: z.string().min(1),
  seats: z.number().int().positive(),
  quoteId: z.uuid(),
  tariffId: z.uuid(),
  tariffVersion: z.number().int().positive(),
  priceMinor: z.number().int().nonnegative(),
  currency: z.string().length(3),
  orderable: z.boolean(),
  approximate: z.boolean(),
  /** Расчётное время подачи ближайшей свободной машины этого класса (Фаза 6), с. */
  etaToPickupS: z.number().int().nonnegative().nullable().optional(),
  /** Информация о динамическом коэффициенте спроса (Фаза 11). */
  surge: SurgeQuoteInfo.optional(),
  breakdown: FareBreakdown,
});
export type QuoteOption = z.infer<typeof QuoteOption>;

export const CreateQuotesResponse = z.object({
  quoteGroupId: z.uuid(),
  expiresAt: z.iso.datetime(),
  route: z.object({
    selectedRouteId: z.string(),
    distanceM: z.number().int().nonnegative(),
    durationS: z.number().int().nonnegative(),
    etaS: z.number().int().nonnegative(),
    etaFactor: z.number().positive(),
    etaLabel: z.string().nullable(),
    polyline6: z.string().min(1),
    bbox: RouteBbox,
    alternatives: z.array(RouteCandidate),
    snapped: z.object({
      pickup: SnappedEndpoint,
      dropoff: SnappedEndpoint,
    }),
    warnings: z.array(z.string()),
    dropoffOutsideServiceArea: z.boolean(),
  }),
  options: z.array(QuoteOption).min(1),
});
export type CreateQuotesResponse = z.infer<typeof CreateQuotesResponse>;

/** GET /api/v1/pricing/quotes/:id */
export const QuoteIdParams = z.object({ id: z.uuid() });

export const QuoteStatusResponse = z.object({
  quoteId: z.uuid(),
  quoteGroupId: z.uuid(),
  vehicleClass: z.string(),
  tariffId: z.uuid(),
  status: z.enum(["active", "expired", "consumed"]),
  orderable: z.boolean(),
  approximate: z.boolean(),
  expiresAt: z.iso.datetime(),
  priceMinor: z.number().int().nonnegative(),
  currency: z.string().length(3),
});
export type QuoteStatusResponse = z.infer<typeof QuoteStatusResponse>;

/** GET /api/v1/pricing/tariffs?serviceArea=tas */
export const TariffsQuery = z.object({
  serviceArea: z
    .string()
    .regex(/^[a-z0-9_]+$/)
    .optional(),
});
export type TariffsQuery = z.infer<typeof TariffsQuery>;

export const PublicTariffCard = z.object({
  tariffId: z.uuid(),
  vehicleClass: z.string(),
  title: z.string(),
  seats: z.number().int().positive(),
  version: z.number().int().positive(),
  currency: z.string().length(3),
  baseFareMinor: z.number().int().nonnegative(),
  perKmMinor: z.number().int().nonnegative(),
  perMinMinor: z.number().int().nonnegative(),
  minFareMinor: z.number().int().nonnegative(),
  roundingStepMinor: z.number().int().positive(),
  freeWaitingS: z.number().int().nonnegative(),
  waitingPerMinMinor: z.number().int().nonnegative(),
  cancelFeeMinor: z.number().int().nonnegative(),
  validFrom: z.iso.datetime(),
});
export type PublicTariffCard = z.infer<typeof PublicTariffCard>;

export const PublicTariffList = z.object({
  serviceArea: z.string(),
  timezone: z.string(),
  currency: z.string().length(3),
  items: z.array(PublicTariffCard),
  zoneSurcharges: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      appliesTo: z.enum(["pickup", "dropoff", "both"]),
      amountMinor: z.number().int().nonnegative(),
    }),
  ),
});
export type PublicTariffList = z.infer<typeof PublicTariffList>;

/** Dev: POST /api/v1/dev/pricing/simulate — проверка часа пик и версий тарифов в любой момент времени at */
export const DevSimulatePricingBody = z.object({
  serviceArea: z
    .string()
    .regex(/^[a-z0-9_]+$/)
    .optional(),
  distanceM: z.number().int().min(0).max(500_000),
  durationS: z.number().int().min(0).max(86_400),
  at: z.iso.datetime(),
  pickup: LatLon.optional(),
  dropoff: LatLon.optional(),
  dropoffOutsideServiceArea: z.boolean().default(false),
});
export type DevSimulatePricingBody = z.infer<typeof DevSimulatePricingBody>;

export const DevSimulatePricingResponse = z.object({
  at: z.iso.datetime(),
  timezone: z.string(),
  localTime: z.string(),
  localWeekday: z.number().int().min(0).max(6),
  etaFactor: z.number().positive(),
  etaLabel: z.string().nullable(),
  etaS: z.number().int().nonnegative(),
  options: z.array(
    z.object({
      vehicleClass: z.string(),
      title: z.string(),
      tariffId: z.uuid(),
      tariffVersion: z.number().int().positive(),
      priceMinor: z.number().int().nonnegative(),
      currency: z.string().length(3),
      breakdown: FareBreakdown,
    }),
  ),
});
export type DevSimulatePricingResponse = z.infer<typeof DevSimulatePricingResponse>;
