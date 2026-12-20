import type { DocumentKind, DriverProfile, DriverProfileStatus } from "@taxi/contracts";

export const DOCUMENT_LABELS: Record<DocumentKind, string> = {
  license_front: "Водительское удостоверение — лицевая сторона",
  license_back: "Водительское удостоверение — оборотная сторона",
  vehicle_registration: "Техпаспорт автомобиля",
  driver_photo: "Фото водителя (необязательно)",
};

export const CLASS_OPTIONS = [
  { code: "econom", title: "Эконом", hint: "машине не больше 14 лет, от 4 мест" },
  { code: "comfort", title: "Комфорт", hint: "не старше 10 лет" },
  { code: "business", title: "Бизнес", hint: "не старше 7 лет" },
  { code: "xl", title: "Минивэн (XL)", hint: "не старше 12 лет, от 6 мест" },
] as const;

export const STATUS_LABELS: Record<DriverProfileStatus, string> = {
  draft: "черновик",
  pending_review: "на проверке",
  approved: "одобрен",
  rejected: "отклонён",
  suspended: "приостановлен",
};

export const ONBOARDING_STEPS = [
  { key: "profile", title: "Личные данные" },
  { key: "vehicle", title: "Автомобиль" },
  { key: "documents", title: "Документы" },
  { key: "review", title: "Отправка" },
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]["key"];

export function missingLabel(item: string): { text: string; step: OnboardingStep } {
  if (item === "licenseNumber") return { text: "номер водительского удостоверения", step: "profile" };
  if (item === "licenseExpiresAt") return { text: "срок действия прав (в будущем)", step: "profile" };
  if (item === "vehicle") return { text: "текущий автомобиль", step: "vehicle" };
  const kind = item.replace("document:", "") as DocumentKind;
  return { text: DOCUMENT_LABELS[kind] ?? item, step: "documents" };
}

/** С какого шага продолжить мастер: первый, где чего-то не хватает. */
export function firstIncompleteStep(profile: DriverProfile | undefined): OnboardingStep {
  if (!profile) return "profile";
  const steps = profile.missing.map((m) => missingLabel(m).step);
  for (const s of ["profile", "vehicle", "documents"] as const) if (steps.includes(s)) return s;
  return "review";
}
