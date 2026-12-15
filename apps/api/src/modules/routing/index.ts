/**
 * Публичный интерфейс модуля routing (ADR 0001).
 */
export { OsrmClient, type RoutingProvider } from "./osrm.client";
export { registerRoutingRoutes } from "./routes";
export { type EtaMultiplierContext, RoutingService } from "./routing.service";
