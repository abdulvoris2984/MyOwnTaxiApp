/**
 * Публичный интерфейс модуля orders (ADR 0001).
 */
export { decide, type OrderActor, type OrderCommand, type OrderStateSnapshot } from "./order-machine";
export { OrderService } from "./orders.service";
export { insertOutboxEvent, OutboxRelay, type OutboxTargets } from "./outbox";
export { registerOrderRoutes } from "./routes";
