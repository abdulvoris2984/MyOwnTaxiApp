import type { AuthUser } from "./access-token";

/**
 * Объектная авторизация (защита от BOLA / IDOR, ADR 0022): «твоё ли это?».
 * Функции-политики чистые — их легко покрыть таблицей юнит-тестов.
 * При отказе сервис отвечает 404, а не 403: не подтверждаем, что объект с таким id существует.
 */

export function canReadDriverDocument(actor: AuthUser, doc: { driverId: string }): boolean {
  return doc.driverId === actor.id || actor.roles.includes("admin");
}

export function canManageDriverProfile(actor: AuthUser, profile: { userId: string }): boolean {
  return profile.userId === actor.id;
}

export function canReviewDrivers(actor: AuthUser): boolean {
  return actor.roles.includes("admin");
}
