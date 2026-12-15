/**
 * Публичный интерфейс модуля geo (ADR 0001).
 * Соседние модули (например, dev или будущие orders/routing) импортируют ТОЛЬКО отсюда.
 */
export { GeocodingGateway, type GeocodingGatewayOptions } from "./geocoding.service";
export type { GeocodingProvider, ProviderCandidate } from "./providers/types";
export { getServiceAreas, invalidateServiceAreas } from "./service-areas.service";
