/**
 * Публичный интерфейс модуля surge (ADR 0001).
 */
export { registerSurgeRoutes } from "./routes";
export {
  type SurgeLookupResult,
  SurgeService,
  surgeDemandHllKey,
} from "./surge.service";
export {
  applyEwma,
  applyHysteresis,
  applySpatialSmoothing,
  computeDemand,
  computePressure,
  computeSurgeBatch,
  evaluatePiecewiseCurve,
  roundToTenth,
} from "./surge-calculator";
