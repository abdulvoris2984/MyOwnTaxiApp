/**
 * Симулятор ботов-водителей (Фаза 6, порт 3100):
 * - каждый бот входит через настоящий API (/dev/auth/login-as), открывает смену (/driver/shifts)
 *   и подключается к WebSocket /driver как обычный водитель;
 * - едет по настоящим маршрутам OSRM по Ташкенту с реалистичным шумом GPS, выбросами и светофорами;
 * - HTTP API управления: POST /bots, GET /bots, DELETE /bots/:id, DELETE /bots, POST /control, GET /health.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { applyGpsNoise, RouteFollower, randomPointInMultiPolygon, SeededRng } from "@taxi/sim-core";
import { io as createIo, type Socket } from "socket.io-client";

const PORT = Number(process.env.SIM_PORT ?? 3100);
const API_URL = (process.env.SIM_API_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const OSRM_URL = (process.env.OSRM_URL ?? "http://127.0.0.1:5000").replace(/\/$/, "");
const DRIVER_ORIGIN = "http://driver.localhost:5173";

// Сидированные одобренные водители из db/seeds/003_users.sql + 005_drivers.sql (все 4 класса: econom, comfort, business, xl)
const DEFAULT_DRIVER_IDS = [
  "019ac000-0000-7000-8000-000000000201",
  "019ac000-0000-7000-8000-000000000202",
  "019ac000-0000-7000-8000-000000000203",
  "019ac000-0000-7000-8000-000000000204",
  "019ac000-0000-7000-8000-000000000205",
];

type SimControl = {
  speedMultiplier: number;
  noiseM: number;
  outlierProb: number;
  dropoutProb: number;
  paused: boolean;
  acceptProb: number;
  ignoreProb: number;
  lateAcceptProb: number;
};

type BotState = {
  id: string;
  driverId: string;
  vehicleClass: string;
  state: "parked" | "driving";
  lat: number;
  lon: number;
  bearing: number;
  speedMps: number;
  seq: number;
  deviceSessionId: string;
  shiftId: string;
  accessToken: string;
  socket: Socket;
  rng: SeededRng;
  follower: RouteFollower | null;
  parkedTicksLeft: number;
  virtualMs: number;
  sentPoints: number;
};

const control: SimControl = {
  speedMultiplier: 1,
  noiseM: 8,
  outlierProb: 0.01,
  dropoutProb: 0.02,
  paused: false,
  acceptProb: 0.8,
  ignoreProb: 0.05,
  lateAcceptProb: 0.02,
};

const bots = new Map<string, BotState>();
let cachedArea: { coordinates: [number, number][][][]; bbox: [number, number, number, number] } | null = null;

async function loadServiceArea() {
  if (cachedArea) return cachedArea;
  const res = await fetch(`${API_URL}/api/v1/geo/service-areas`);
  if (!res.ok) throw new Error(`service-areas HTTP ${res.status}`);
  const data = (await res.json()) as {
    features: Array<{
      geometry: { coordinates: [number, number][][][] };
      properties: { maxBounds?: [number, number, number, number] };
    }>;
  };
  const area = data.features[0];
  if (!area) throw new Error("Не найдена зона обслуживания");
  cachedArea = {
    coordinates: area.geometry.coordinates,
    bbox: area.properties.maxBounds ?? [69.15, 41.22, 69.38, 41.39],
  };
  return cachedArea;
}

async function fetchOsrmPolyline(
  from: { lat: number; lon: number },
  to: { lat: number; lon: number },
): Promise<string | null> {
  const url = `${OSRM_URL}/route/v1/driving/${from.lon.toFixed(6)},${from.lat.toFixed(6)};${to.lon.toFixed(6)},${to.lat.toFixed(6)}?overview=full&geometries=polyline6`;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = (await res.json()) as { routes?: Array<{ geometry?: string }> };
    return data.routes?.[0]?.geometry ?? null;
  } catch {
    return null;
  }
}

async function spawnBot(driverId: string, seed: number): Promise<BotState> {
  const area = await loadServiceArea();
  const rng = new SeededRng(seed);
  const start = randomPointInMultiPolygon(area.coordinates, area.bbox, rng);

  const loginRes = await fetch(`${API_URL}/api/v1/dev/auth/login-as`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: DRIVER_ORIGIN },
    body: JSON.stringify({ userId: driverId, deviceName: `sim-bot-${seed}` }),
  });
  if (!loginRes.ok) throw new Error(`login-as ${driverId}: ${loginRes.status}`);
  const login = (await loginRes.json()) as { accessToken: string };

  const shiftRes = await fetch(`${API_URL}/api/v1/driver/shifts`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${login.accessToken}`,
      origin: DRIVER_ORIGIN,
    },
    body: JSON.stringify({
      location: { lat: start.lat, lon: start.lon, accuracyM: 8, deviceTs: new Date().toISOString() },
    }),
  });
  if (!shiftRes.ok) throw new Error(`start shift ${driverId}: ${shiftRes.status} ${await shiftRes.text()}`);
  const shift = (await shiftRes.json()) as {
    shiftId: string;
    deviceSessionId: string;
    vehicleClass: string;
  };

  const socket = createIo(`${API_URL}/driver`, {
    transports: ["websocket"],
    extraHeaders: { origin: DRIVER_ORIGIN },
    auth: { token: login.accessToken, tabId: `sim-${driverId}` },
  });

  const bot: BotState = {
    id: driverId,
    driverId,
    vehicleClass: shift.vehicleClass,
    state: "parked",
    lat: start.lat,
    lon: start.lon,
    bearing: 0,
    speedMps: 0,
    seq: 1,
    deviceSessionId: shift.deviceSessionId,
    shiftId: shift.shiftId,
    accessToken: login.accessToken,
    socket,
    rng,
    follower: null,
    parkedTicksLeft: 1,
    virtualMs: Date.now(),
    sentPoints: 0,
  };
  socket.on("offer.created", (env: { payload?: { offerId?: string } } | { offerId?: string }) => {
    const offerId =
      "payload" in env && env.payload?.offerId ? env.payload.offerId : "offerId" in env ? env.offerId : undefined;
    if (!offerId) return;
    const roll = bot.rng.next();
    if (roll < control.ignoreProb) return; // Молчим — проверяем таймаут
    const willAccept = bot.rng.next() < control.acceptProb;
    const late = bot.rng.next() < control.lateAcceptProb;
    const delayMs = late ? 17_500 : Math.round(bot.rng.range(1000, 6000));
    setTimeout(() => {
      const url = willAccept
        ? `${API_URL}/api/v1/driver/offers/${offerId}/accept`
        : `${API_URL}/api/v1/driver/offers/${offerId}/decline`;
      void fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bot.accessToken}`,
          origin: DRIVER_ORIGIN,
        },
        body: willAccept ? undefined : JSON.stringify({ reason: "too_far" }),
      }).catch(() => undefined);
    }, delayMs);
  });

  bots.set(bot.id, bot);
  return bot;
}

async function stopBot(botId: string): Promise<boolean> {
  const bot = bots.get(botId);
  if (!bot) return false;
  bots.delete(botId);
  bot.socket.disconnect();
  await fetch(`${API_URL}/api/v1/driver/shifts/current/end`, {
    method: "POST",
    headers: { authorization: `Bearer ${bot.accessToken}`, origin: DRIVER_ORIGIN },
  }).catch(() => undefined);
  return true;
}

async function stepAllBots() {
  if (control.paused || bots.size === 0) return;
  const area = await loadServiceArea().catch(() => null);
  if (!area) return;

  const dtVirtualS = Math.max(1, control.speedMultiplier);

  for (const bot of bots.values()) {
    bot.virtualMs += dtVirtualS * 1000;

    if (bot.state === "parked") {
      bot.parkedTicksLeft -= 1;
      if (bot.parkedTicksLeft <= 0) {
        const dest = randomPointInMultiPolygon(area.coordinates, area.bbox, bot.rng);
        const poly = await fetchOsrmPolyline({ lat: bot.lat, lon: bot.lon }, dest);
        if (poly) {
          try {
            bot.follower = RouteFollower.fromPolyline6(poly);
            bot.state = "driving";
          } catch {
            bot.parkedTicksLeft = 2;
          }
        } else {
          bot.parkedTicksLeft = 2;
        }
      }
    } else if (bot.follower) {
      // Случайная остановка на светофоре (5% шанс)
      const baseSpeed = bot.rng.next() < 0.05 ? 0 : bot.rng.range(8, 16);
      const next = bot.follower.advance(dtVirtualS, baseSpeed);
      bot.lat = next.lat;
      bot.lon = next.lon;
      bot.bearing = next.bearingDeg;
      bot.speedMps = next.speedMps;
      if (next.done) {
        bot.follower = null;
        bot.state = "parked";
        bot.parkedTicksLeft = bot.rng.int(2, 5);
      }
    }

    if (bot.socket.connected) {
      const sample = applyGpsNoise(
        { lat: bot.lat, lon: bot.lon },
        { sigmaM: control.noiseM, outlierProb: control.outlierProb, dropoutProb: control.dropoutProb },
        bot.rng,
      );
      if (sample) {
        bot.seq += 1;
        bot.sentPoints += 1;
        bot.socket.emit("driver.location.update", {
          v: 1,
          deviceSessionId: bot.deviceSessionId,
          points: [
            {
              seq: bot.seq,
              lat: sample.lat,
              lon: sample.lon,
              accuracyM: sample.accuracyM,
              speedMps: Math.round(bot.speedMps * 10) / 10,
              headingDeg: Math.round(bot.bearing),
              deviceTs: new Date().toISOString(),
              source: "sim",
            },
          ],
        });
      }
    }
  }
}

setInterval(() => {
  void stepAllBots();
}, 1_500);

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    sendJson(res, 204, {});
    return;
  }

  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, bots: bots.size, control });
      return;
    }

    if (req.method === "GET" && url.pathname === "/bots") {
      sendJson(res, 200, {
        control,
        items: [...bots.values()].map((b) => ({
          id: b.id,
          driverId: b.driverId,
          vehicleClass: b.vehicleClass,
          state: b.state,
          lat: b.lat,
          lon: b.lon,
          bearing: Math.round(b.bearing),
          speedMps: Math.round(b.speedMps * 10) / 10,
          sentPoints: b.sentPoints,
          connected: b.socket.connected,
        })),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/bots") {
      const body = await readJsonBody(req);
      const count = Math.min(DEFAULT_DRIVER_IDS.length, Math.max(1, Number(body.count ?? 2)));
      const seed = Number(body.seed ?? 42);
      const spawned: string[] = [];
      for (let i = 0; i < count; i++) {
        const driverId = DEFAULT_DRIVER_IDS[i];
        if (!driverId || bots.has(driverId)) continue;
        await spawnBot(driverId, seed + i * 17);
        spawned.push(driverId);
      }
      sendJson(res, 201, { spawned, total: bots.size });
      return;
    }

    if (req.method === "DELETE" && url.pathname === "/bots") {
      const ids = [...bots.keys()];
      for (const id of ids) await stopBot(id);
      sendJson(res, 200, { stopped: ids.length });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/bots/")) {
      const id = url.pathname.slice("/bots/".length);
      const ok = await stopBot(id);
      sendJson(res, ok ? 200 : 404, { ok });
      return;
    }

    if (req.method === "POST" && url.pathname === "/control") {
      const body = await readJsonBody(req);
      if (typeof body.speedMultiplier === "number")
        control.speedMultiplier = Math.max(1, Math.min(20, body.speedMultiplier));
      if (typeof body.noiseM === "number") control.noiseM = Math.max(0, Math.min(80, body.noiseM));
      if (typeof body.outlierProb === "number") control.outlierProb = Math.max(0, Math.min(0.5, body.outlierProb));
      if (typeof body.dropoutProb === "number") control.dropoutProb = Math.max(0, Math.min(0.5, body.dropoutProb));
      if (typeof body.paused === "boolean") control.paused = body.paused;
      sendJson(res, 200, { control });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    sendJson(res, 500, { error: (err as Error).message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Симулятор ботов-водителей запущен на http://127.0.0.1:${PORT} (API=${API_URL}, OSRM=${OSRM_URL})`);
});
