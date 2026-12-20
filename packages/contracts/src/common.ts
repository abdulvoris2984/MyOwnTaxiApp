import { z } from "zod";

/**
 * Точка на карте. Во всём API координаты — объект с именованными полями,
 * чтобы никогда не путать порядок (в GeoJSON, OSRM и Redis он обратный: [lon, lat]).
 */
export const LatLon = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});
export type LatLon = z.infer<typeof LatLon>;

/** Стабильные коды ошибок. Фронтенд решает по коду, что показать пользователю. */
export const ErrorCode = z.enum([
  "VALIDATION_FAILED",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "SAVED_PLACE_KIND_TAKEN",
  "PICKUP_OUTSIDE_SERVICE_AREA",
  "TOO_CLOSE",
  "TOO_FAR",
  "POINT_NOT_ROUTABLE",
  "ROUTE_NOT_FOUND",
  "QUOTE_EXPIRED",
  "QUOTE_NOT_FOUND",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
  "SERVICE_UNAVAILABLE",
  "GEOCODER_UNAVAILABLE",
  "ROUTING_UNAVAILABLE",
  // Фаза 4: аутентификация
  "TOKEN_MISSING",
  "TOKEN_EXPIRED",
  "TOKEN_INVALID",
  "SESSION_REVOKED",
  "FORBIDDEN",
  "PHONE_INVALID",
  "OTP_INVALID",
  "OTP_EXPIRED",
  "OTP_TOO_MANY_ATTEMPTS",
  "OTP_ALREADY_USED",
  "OTP_RESEND_TOO_EARLY",
  "OTP_DAILY_LIMIT",
  "REFRESH_INVALID",
  "REFRESH_REUSED",
  "USER_BLOCKED",
  // Фаза 4: профиль водителя, автомобили, документы
  "DRIVER_PROFILE_EXISTS",
  "PROFILE_LOCKED",
  "PROFILE_INCOMPLETE",
  "INVALID_STATE_TRANSITION",
  "CONCURRENT_MODIFICATION",
  "LICENSE_TAKEN",
  "PLATE_INVALID",
  "PLATE_TAKEN",
  "VEHICLE_CLASS_NOT_ALLOWED",
  "UNSUPPORTED_MEDIA_TYPE",
  "PAYLOAD_TOO_LARGE",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/** Единый конверт ошибки: любой ответ 4xx/5xx нашего API выглядит так. */
export const ErrorEnvelope = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string(),
    details: z.unknown().optional(),
  }),
  requestId: z.string().min(1),
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelope>;
