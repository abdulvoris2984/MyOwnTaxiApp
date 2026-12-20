import type { OrderDto, OrderStatus } from "@taxi/contracts";
import { assign, setup } from "xstate";

export type OrderFlowContext = {
  idempotencyKey: string;
  order: OrderDto | null;
  knownVersion: number;
  error: string | null;
};

export type OrderFlowEvent =
  | { type: "BEGIN_CREATE" }
  | { type: "CREATE_FAILED"; error: string }
  | { type: "SYNC"; order: OrderDto | null }
  | { type: "SERVER_EVENT"; order: OrderDto }
  | { type: "RESET" };

function targetForStatus(status: OrderStatus | null): string {
  switch (status) {
    case "searching":
      return "#orderFlow.searching";
    case "driver_assigned":
      return "#orderFlow.driverAssigned";
    case "driver_arrived":
      return "#orderFlow.driverArrived";
    case "in_progress":
      return "#orderFlow.inProgress";
    case "completed":
      return "#orderFlow.completed";
    case "cancelled":
      return "#orderFlow.cancelled";
    case "no_drivers_found":
      return "#orderFlow.noDrivers";
    default:
      return "#orderFlow.idle";
  }
}

/**
 * Клиентская машина состояний заказа XState v5 (Фаза 7):
 * - НИКОГДА не решает переходы сама — отражает состояние сервера;
 * - хранит `idempotencyKey` на намерение «Заказать» до получения ответа или сброса;
 * - игнорирует WS-события с `version <= knownVersion` (защита от перестановки);
 * - событие `SYNC` переводит машину в актуальное серверное состояние из любого текущего.
 */
export const orderFlowMachine = setup({
  types: {
    context: {} as OrderFlowContext,
    events: {} as OrderFlowEvent,
  },
  guards: {
    isNewerVersion: ({ context, event }) => {
      if (event.type !== "SERVER_EVENT") return false;
      if (context.order && context.order.id === event.order.id) {
        return event.order.version > context.knownVersion;
      }
      return true;
    },
  },
  actions: {
    applyOrder: assign({
      order: ({ event }) => (event.type === "SYNC" || event.type === "SERVER_EVENT" ? event.order : null),
      knownVersion: ({ event }) =>
        (event.type === "SYNC" || event.type === "SERVER_EVENT") && event.order ? event.order.version : 0,
      error: () => null,
    }),
    rotateIdempotencyKey: assign({
      idempotencyKey: () => crypto.randomUUID(),
    }),
  },
}).createMachine({
  id: "orderFlow",
  initial: "idle",
  context: () => ({
    idempotencyKey: crypto.randomUUID(),
    order: null,
    knownVersion: 0,
    error: null,
  }),
  on: {
    SYNC: [
      { guard: ({ event }) => event.order?.status === "searching", target: ".searching", actions: "applyOrder" },
      {
        guard: ({ event }) => event.order?.status === "driver_assigned",
        target: ".driverAssigned",
        actions: "applyOrder",
      },
      {
        guard: ({ event }) => event.order?.status === "driver_arrived",
        target: ".driverArrived",
        actions: "applyOrder",
      },
      { guard: ({ event }) => event.order?.status === "in_progress", target: ".inProgress", actions: "applyOrder" },
      { guard: ({ event }) => event.order?.status === "completed", target: ".completed", actions: "applyOrder" },
      { guard: ({ event }) => event.order?.status === "cancelled", target: ".cancelled", actions: "applyOrder" },
      { guard: ({ event }) => event.order?.status === "no_drivers_found", target: ".noDrivers", actions: "applyOrder" },
      { target: ".idle", actions: "applyOrder" },
    ],
    SERVER_EVENT: [
      {
        guard: ({ context, event }) =>
          event.order.status === "searching" && (!context.order || event.order.version > context.knownVersion),
        target: ".searching",
        actions: "applyOrder",
      },
      {
        guard: ({ context, event }) =>
          event.order.status === "driver_assigned" && (!context.order || event.order.version > context.knownVersion),
        target: ".driverAssigned",
        actions: "applyOrder",
      },
      {
        guard: ({ context, event }) =>
          event.order.status === "driver_arrived" && (!context.order || event.order.version > context.knownVersion),
        target: ".driverArrived",
        actions: "applyOrder",
      },
      {
        guard: ({ context, event }) =>
          event.order.status === "in_progress" && (!context.order || event.order.version > context.knownVersion),
        target: ".inProgress",
        actions: "applyOrder",
      },
      {
        guard: ({ context, event }) =>
          event.order.status === "completed" && (!context.order || event.order.version > context.knownVersion),
        target: ".completed",
        actions: "applyOrder",
      },
      {
        guard: ({ context, event }) =>
          event.order.status === "cancelled" && (!context.order || event.order.version > context.knownVersion),
        target: ".cancelled",
        actions: "applyOrder",
      },
      {
        guard: ({ context, event }) =>
          event.order.status === "no_drivers_found" && (!context.order || event.order.version > context.knownVersion),
        target: ".noDrivers",
        actions: "applyOrder",
      },
    ],
    RESET: {
      target: ".idle",
      actions: [assign({ order: null, knownVersion: 0, error: null }), "rotateIdempotencyKey"],
    },
  },
  states: {
    idle: {
      on: {
        BEGIN_CREATE: { target: "creatingOrder", actions: assign({ error: null }) },
      },
    },
    creatingOrder: {
      on: {
        CREATE_FAILED: {
          target: "idle",
          actions: assign({ error: ({ event }) => event.error }),
        },
      },
    },
    searching: {},
    driverAssigned: {},
    driverArrived: {},
    inProgress: {},
    completed: {},
    cancelled: {},
    noDrivers: {},
  },
});

export { targetForStatus };
