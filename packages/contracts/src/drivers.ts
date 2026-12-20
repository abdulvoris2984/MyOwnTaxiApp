import { z } from "zod";
import { DriverProfileStatus, PublicUser, UserStatus } from "./identity";

export const VehicleClassCode = z.string().regex(/^[a-z0-9_]+$/);

export const DocumentKind = z.enum(["license_front", "license_back", "vehicle_registration", "driver_photo"]);
export type DocumentKind = z.infer<typeof DocumentKind>;

/** Документы, без которых заявку нельзя отправить на проверку (фото водителя — по желанию). */
export const REQUIRED_DOCUMENT_KINDS: readonly DocumentKind[] = [
  "license_front",
  "license_back",
  "vehicle_registration",
];

export const Vehicle = z.object({
  id: z.uuid(),
  make: z.string(),
  model: z.string(),
  color: z.string(),
  year: z.number().int(),
  plateNormalized: z.string(),
  plateDisplay: z.string(),
  seats: z.number().int(),
  vehicleClass: z.string(),
  status: z.enum(["active", "inactive"]),
  isCurrent: z.boolean(),
});
export type Vehicle = z.infer<typeof Vehicle>;

export const DriverDocument = z.object({
  id: z.uuid(),
  kind: DocumentKind,
  mimeType: z.string(),
  sizeBytes: z.number().int().positive(),
  status: z.enum(["uploaded", "accepted", "rejected"]),
  expiresAt: z.iso.date().nullable(),
  uploadedAt: z.iso.datetime(),
});
export type DriverDocument = z.infer<typeof DriverDocument>;

export const DriverProfile = z.object({
  userId: z.uuid(),
  status: DriverProfileStatus,
  firstName: z.string(),
  lastName: z.string(),
  licenseNumberLast4: z.string().nullable(),
  licenseExpiresAt: z.iso.date().nullable(),
  rejectReason: z.string().nullable(),
  reviewedAt: z.iso.datetime().nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  vehicles: z.array(Vehicle),
  documents: z.array(DriverDocument),
  /** Чего не хватает для отправки на проверку (пусто — можно отправлять) */
  missing: z.array(z.string()),
});
export type DriverProfile = z.infer<typeof DriverProfile>;

const Name = z.string().trim().min(1).max(60);
/** Водительское удостоверение Узбекистана: 2 буквы серии + 7 цифр (пробелы допускаются при вводе). */
const LicenseNumber = z
  .string()
  .trim()
  .transform((s) => s.replace(/[\s-]/g, "").toUpperCase())
  .pipe(z.string().regex(/^[A-Z]{2}\d{7}$/, "Формат: AF1234567"));

export const DriverProfileCreateBody = z.object({
  firstName: Name,
  lastName: Name,
  licenseNumber: LicenseNumber.optional(),
  licenseExpiresAt: z.iso.date().optional(),
});
export type DriverProfileCreateBody = z.input<typeof DriverProfileCreateBody>;

export const DriverProfilePatchBody = z.object({
  version: z.number().int().positive(),
  firstName: Name.optional(),
  lastName: Name.optional(),
  licenseNumber: LicenseNumber.optional(),
  licenseExpiresAt: z.iso.date().optional(),
});
export type DriverProfilePatchBody = z.input<typeof DriverProfilePatchBody>;

export const VersionBody = z.object({ version: z.number().int().positive() });
export type VersionBody = z.infer<typeof VersionBody>;

const CURRENT_YEAR_CAP = 2100;
export const VehicleCreateBody = z.object({
  make: z.string().trim().min(1).max(40),
  model: z.string().trim().min(1).max(40),
  color: z.string().trim().min(1).max(30),
  year: z.number().int().min(1990).max(CURRENT_YEAR_CAP),
  plate: z.string().trim().min(5).max(20),
  seats: z.number().int().min(1).max(20),
  requestedClass: VehicleClassCode,
});
export type VehicleCreateBody = z.infer<typeof VehicleCreateBody>;

export const VehiclePatchBody = VehicleCreateBody.partial();
export type VehiclePatchBody = z.infer<typeof VehiclePatchBody>;

export const VehicleIdParams = z.object({ id: z.uuid() });
export const DocumentIdParams = z.object({ id: z.uuid() });

// --- Админка ---

export const AdminDriverListQuery = z.object({
  status: DriverProfileStatus.default("pending_review"),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type AdminDriverListQuery = z.input<typeof AdminDriverListQuery>;

export const AdminDriverListItem = z.object({
  userId: z.uuid(),
  firstName: z.string(),
  lastName: z.string(),
  status: DriverProfileStatus,
  phoneMasked: z.string().nullable(),
  updatedAt: z.iso.datetime(),
  version: z.number().int(),
  vehicle: z
    .object({ plateDisplay: z.string(), make: z.string(), model: z.string(), vehicleClass: z.string() })
    .nullable(),
  documentsCount: z.number().int().nonnegative(),
});
export type AdminDriverListItem = z.infer<typeof AdminDriverListItem>;

export const AdminDriverList = z.object({
  items: z.array(AdminDriverListItem),
  nextCursor: z.string().nullable(),
});
export type AdminDriverList = z.infer<typeof AdminDriverList>;

export const AuthEventItem = z.object({
  id: z.number().int(),
  type: z.string(),
  createdAt: z.iso.datetime(),
  meta: z.record(z.string(), z.unknown()),
});
export type AuthEventItem = z.infer<typeof AuthEventItem>;

export const AdminDriverDetails = z.object({
  profile: DriverProfile,
  user: PublicUser.extend({ status: UserStatus }),
  events: z.array(AuthEventItem),
});
export type AdminDriverDetails = z.infer<typeof AdminDriverDetails>;

export const AdminUserIdParams = z.object({ userId: z.uuid() });

export const AdminApproveBody = z.object({
  version: z.number().int().positive(),
  vehicleClass: VehicleClassCode,
});
export type AdminApproveBody = z.infer<typeof AdminApproveBody>;

export const AdminRejectBody = z.object({
  version: z.number().int().positive(),
  reason: z.string().trim().min(3).max(300),
});
export type AdminRejectBody = z.infer<typeof AdminRejectBody>;

export const AdminStatusChangeBody = z.object({
  version: z.number().int().positive(),
  reason: z.string().trim().max(300).optional(),
});
export type AdminStatusChangeBody = z.infer<typeof AdminStatusChangeBody>;

export const AdminBlockBody = z.object({ reason: z.string().trim().min(3).max(300) });
export type AdminBlockBody = z.infer<typeof AdminBlockBody>;

export const AdminBlockResponse = z.object({
  userId: z.uuid(),
  status: UserStatus,
  revokedSessions: z.number().int().nonnegative(),
});
export type AdminBlockResponse = z.infer<typeof AdminBlockResponse>;
