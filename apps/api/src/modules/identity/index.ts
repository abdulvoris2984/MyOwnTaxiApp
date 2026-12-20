/**
 * Публичный интерфейс модуля identity (ADR 0001).
 * Чужие модули не ходят в таблицы identity.* напрямую — только через функции ниже.
 */
export type { AuthUser } from "./access-token";
export { AuthService } from "./auth.service";
export { DriversService } from "./drivers.service";
export {
  createRequireFreshRole,
  createRequirePermission,
  createRequireRole,
  createRequireUser,
  getAuthUser,
  registerAuth,
} from "./guards";
export { IDENTITY_JOB_NAMES, type IdentityJobName, runIdentityJob, startIdentityJobs } from "./jobs";
export { JwtKeyStore, loadJwtKeyStore } from "./jwt-keys";
export type { Permission } from "./permissions";
export { DevInboxSmsSender, MemorySmsSender, readDevInbox, type SmsSender } from "./sms";
export { LocalFileStorage } from "./storage";
export { findUserById, listActiveUserIdsByRole, listUsers, toPublicUser } from "./users.repository";
