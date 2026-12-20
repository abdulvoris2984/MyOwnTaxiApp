/**
 * Публичный интерфейс модуля pricing (ADR 0001).
 */
export { resolveEtaFactor, type TimeFactorRule } from "./eta-factor";
export { calculateFare, divRoundHalfUp, roundToStepHalfUp, type TariffSpec } from "./fare-calculator";
export { PricingService } from "./quotes.service";
export { registerPricingRoutes } from "./routes";
export { activeTariffsCacheKey, type ConsumedQuoteSnapshot, consumeQuoteInTx } from "./tariffs.repository";
