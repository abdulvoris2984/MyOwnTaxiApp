/**
 * Публичный интерфейс модуля identity (ADR 0001).
 * Чужие модули не ходят в таблицу identity.users напрямую — только через функции ниже.
 */
export { createRequireUser, getAuthUser, registerDevAuth } from "./dev-auth";
export { findUserById, listUsers } from "./users.repository";
