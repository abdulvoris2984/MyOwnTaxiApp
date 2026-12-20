/**
 * Публичный интерфейс модуля realtime (ADR 0001).
 * Остальные модули публикуют события и уведомления только через RealtimeService.
 */
export { isOriginAllowed } from "./origin-check";
export { SocketRateLimiter } from "./rate-limiter";
export { RealtimeService } from "./realtime.service";
export { registerRealtimeRoutes } from "./routes";
export { appendDurableEvent, readCurrentSeq, readMissedEvents, trimUserStream } from "./stream";
