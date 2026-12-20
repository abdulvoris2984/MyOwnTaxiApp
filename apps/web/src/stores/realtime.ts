import type { RealtimeEnvelope, RealtimeNamespace } from "@taxi/contracts";
import { create } from "zustand";

export type ConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "disconnected" | "unauthorized";

export type RealtimeLogEntry = {
  id: string;
  receivedAt: string;
  direction: "in" | "out" | "sys";
  type: string;
  seq: number | null;
  status: "ok" | "duplicate" | "gap" | "error";
  summary: string;
};

export type PendingCommand = {
  commandId: string;
  type: string;
  sentAt: number;
  attempts: number;
};

const TAB_ID_KEY = "rt:tabId";
const LAST_SEQ_PREFIX = "rt:lastSeq:";
const MAX_RECENT_IDS = 500;
const MAX_LOG_ENTRIES = 200;

function readOrCreateTabId(): string {
  try {
    const existing = window.sessionStorage.getItem(TAB_ID_KEY);
    if (existing) return existing;
    const created = crypto.randomUUID();
    window.sessionStorage.setItem(TAB_ID_KEY, created);
    return created;
  } catch {
    return crypto.randomUUID();
  }
}

export function loadLastSeq(ns: RealtimeNamespace, userId: string): number | null {
  try {
    const raw = window.sessionStorage.getItem(`${LAST_SEQ_PREFIX}${ns}:${userId}`);
    if (raw === null) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

export function saveLastSeq(ns: RealtimeNamespace, userId: string, seq: number): void {
  try {
    window.sessionStorage.setItem(`${LAST_SEQ_PREFIX}${ns}:${userId}`, String(seq));
  } catch {
    // приватный режим
  }
}

type RealtimeStoreState = {
  namespace: RealtimeNamespace | null;
  connection: ConnectionState;
  instanceId: string | null;
  rttMs: number | null;
  serverOffsetMs: number | null;
  reconnectAttempt: number;
  disconnectedSince: number | null;
  lastAppliedSeq: number | null;
  recentEventIds: string[];
  pendingCommands: Record<string, PendingCommand>;
  eventLog: RealtimeLogEntry[];
  tabId: string;
  airplaneUntil: number | null;
  unreadOverride: number | null;

  setConnection: (connection: ConnectionState, extra?: { reconnectAttempt?: number }) => void;
  setHello: (data: {
    namespace: RealtimeNamespace;
    userId: string;
    instanceId: string;
    streamSeq: number;
    resumed: boolean;
  }) => void;
  setClockSync: (rttMs: number, serverOffsetMs: number) => void;
  setLastAppliedSeq: (ns: RealtimeNamespace, userId: string, seq: number) => void;
  recordInboundEnvelope: (ns: RealtimeNamespace, userId: string, env: RealtimeEnvelope) => "ok" | "duplicate" | "gap";
  appendLog: (entry: Omit<RealtimeLogEntry, "id" | "receivedAt">) => void;
  setPendingCommand: (cmd: PendingCommand | null, commandId: string) => void;
  setAirplaneUntil: (until: number | null) => void;
  setUnreadOverride: (count: number | null) => void;
  clearLog: () => void;
  reset: () => void;
};

export const useRealtimeStore = create<RealtimeStoreState>((set, get) => ({
  namespace: null,
  connection: "idle",
  instanceId: null,
  rttMs: null,
  serverOffsetMs: null,
  reconnectAttempt: 0,
  disconnectedSince: null,
  lastAppliedSeq: null,
  recentEventIds: [],
  pendingCommands: {},
  eventLog: [],
  tabId: typeof window !== "undefined" ? readOrCreateTabId() : "ssr",
  airplaneUntil: null,
  unreadOverride: null,

  setConnection: (connection, extra) =>
    set((s) => ({
      connection,
      reconnectAttempt: extra?.reconnectAttempt ?? (connection === "connected" ? 0 : s.reconnectAttempt),
      disconnectedSince:
        connection === "connected" || connection === "idle" ? null : (s.disconnectedSince ?? Date.now()),
    })),

  setHello: ({ namespace, userId, instanceId, streamSeq, resumed }) =>
    set((s) => {
      const stored = loadLastSeq(namespace, userId);
      const nextSeq = resumed ? (stored ?? streamSeq) : streamSeq;
      saveLastSeq(namespace, userId, nextSeq);
      const entry: RealtimeLogEntry = {
        id: crypto.randomUUID(),
        receivedAt: new Date().toISOString(),
        direction: "sys",
        type: "system.hello",
        seq: streamSeq,
        status: "ok",
        summary: `${instanceId} · resumed=${String(resumed)} · seq=${streamSeq}`,
      };
      return {
        namespace,
        connection: "connected",
        instanceId,
        reconnectAttempt: 0,
        disconnectedSince: null,
        lastAppliedSeq: nextSeq,
        eventLog: [entry, ...s.eventLog].slice(0, MAX_LOG_ENTRIES),
      };
    }),

  setClockSync: (rttMs, serverOffsetMs) => set({ rttMs, serverOffsetMs }),

  setLastAppliedSeq: (ns, userId, seq) => {
    saveLastSeq(ns, userId, seq);
    set({ lastAppliedSeq: seq });
  },

  recordInboundEnvelope: (ns, userId, env) => {
    const state = get();
    const isDuplicateById = state.recentEventIds.includes(env.id);
    const isDuplicateBySeq = state.lastAppliedSeq !== null && env.seq <= state.lastAppliedSeq;

    if (isDuplicateById || isDuplicateBySeq) {
      state.appendLog({
        direction: "in",
        type: env.type,
        seq: env.seq,
        status: "duplicate",
        summary: `ignored (дубль #${env.seq})`,
      });
      return "duplicate";
    }

    const isGap = state.lastAppliedSeq !== null && env.seq > state.lastAppliedSeq + 1;
    const nextIds = [...state.recentEventIds, env.id].slice(-MAX_RECENT_IDS);
    saveLastSeq(ns, userId, env.seq);

    set((s) => {
      const entry: RealtimeLogEntry = {
        id: crypto.randomUUID(),
        receivedAt: new Date().toISOString(),
        direction: "in",
        type: env.type,
        seq: env.seq,
        status: isGap ? "gap" : "ok",
        summary: isGap
          ? `ДЫРА seq: ждали ${(s.lastAppliedSeq ?? 0) + 1}, получили ${env.seq}`
          : JSON.stringify(env.data).slice(0, 120),
      };
      return {
        lastAppliedSeq: env.seq,
        recentEventIds: nextIds,
        eventLog: [entry, ...s.eventLog].slice(0, MAX_LOG_ENTRIES),
      };
    });

    return isGap ? "gap" : "ok";
  },

  appendLog: (entry) =>
    set((s) => ({
      eventLog: [
        {
          id: crypto.randomUUID(),
          receivedAt: new Date().toISOString(),
          ...entry,
        },
        ...s.eventLog,
      ].slice(0, MAX_LOG_ENTRIES),
    })),

  setPendingCommand: (cmd, commandId) =>
    set((s) => {
      const next = { ...s.pendingCommands };
      if (cmd) next[commandId] = cmd;
      else delete next[commandId];
      return { pendingCommands: next };
    }),

  setAirplaneUntil: (airplaneUntil) => set({ airplaneUntil }),

  setUnreadOverride: (unreadOverride) => set({ unreadOverride }),

  clearLog: () => set({ eventLog: [] }),

  reset: () =>
    set({
      connection: "idle",
      instanceId: null,
      rttMs: null,
      reconnectAttempt: 0,
      disconnectedSince: null,
      pendingCommands: {},
      airplaneUntil: null,
      unreadOverride: null,
    }),
}));
