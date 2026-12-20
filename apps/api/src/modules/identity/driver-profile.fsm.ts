import type { DriverProfileStatus } from "@taxi/contracts";
import { DomainError } from "../../platform/errors";

/**
 * Профиль водителя — маленький конечный автомат (репетиция заказа в Фазе 7).
 *
 *            submit                 approve
 *  draft ───────────► pending_review ────────► approved ──── suspend ───► suspended
 *    ▲  ◄── withdraw ──┘   │ reject                ▲                          │
 *    │ edit                ▼                       └──────── reinstate ───────┘
 *    └────────────── rejected
 *
 * Реализация — таблица переходов: состояние × событие → новое состояние и кто вправе его вызвать.
 * Условия (guards) вроде «заполнены все документы» проверяет сервис: они требуют данных из БД.
 */
export type DriverProfileEvent = "submit" | "withdraw" | "approve" | "reject" | "edit" | "suspend" | "reinstate";
export type FsmActor = "driver" | "admin" | "system";

type Transition = { to: DriverProfileStatus; actors: readonly FsmActor[] };

export const DRIVER_PROFILE_TRANSITIONS: Readonly<
  Record<DriverProfileStatus, Partial<Record<DriverProfileEvent, Transition>>>
> = {
  draft: {
    submit: { to: "pending_review", actors: ["driver"] },
  },
  pending_review: {
    approve: { to: "approved", actors: ["admin"] },
    reject: { to: "rejected", actors: ["admin"] },
    withdraw: { to: "draft", actors: ["driver"] },
  },
  rejected: {
    edit: { to: "draft", actors: ["driver"] },
  },
  approved: {
    suspend: { to: "suspended", actors: ["admin", "system"] },
  },
  suspended: {
    reinstate: { to: "approved", actors: ["admin"] },
  },
};

/** Вычислить новое состояние или бросить 409 INVALID_STATE_TRANSITION. */
export function transition(from: DriverProfileStatus, event: DriverProfileEvent, actor: FsmActor): DriverProfileStatus {
  const t = DRIVER_PROFILE_TRANSITIONS[from][event];
  if (!t?.actors.includes(actor)) {
    throw new DomainError(
      "INVALID_STATE_TRANSITION",
      `Нельзя выполнить «${event}» для профиля в статусе «${from}»`,
      409,
      { from, event, actor },
    );
  }
  return t.to;
}

/** Состояния, в которых водитель может менять профиль, машины и документы. */
export const EDITABLE_STATUSES: readonly DriverProfileStatus[] = ["draft", "rejected"];
