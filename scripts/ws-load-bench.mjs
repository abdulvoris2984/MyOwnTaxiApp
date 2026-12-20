/**
 * Мини-нагрузочный стенд Фазы 5: открывает N одновременных WebSocket-соединений Socket.IO
 * (по умолчанию 500) против локального API или балансировщика lb (:3080),
 * проверяет распределение по инстансам и считает память процесса клиента/сервера.
 *
 * Запуск:
 *   npm run ws:bench
 *   WS_BENCH_URL=http://127.0.0.1:3080 WS_BENCH_COUNT=500 npm run ws:bench
 */
import { io } from "socket.io-client";

const BASE_URL = process.env.WS_BENCH_URL ?? "http://127.0.0.1:3000";
const COUNT = Number(process.env.WS_BENCH_COUNT ?? 500);
const USER_ID = process.env.WS_BENCH_USER_ID ?? "019ac000-0000-7000-8000-000000000101";
const ORIGIN = "http://passenger.localhost:5173";

async function loginDev() {
  const res = await fetch(`${BASE_URL}/api/v1/dev/auth/login-as`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ userId: USER_ID }),
  });
  if (!res.ok) throw new Error(`dev login failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.accessToken;
}

async function fetchRssMb() {
  try {
    const res = await fetch(`${BASE_URL}/api/v1/dev/instances`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function main() {
  const token = await loginDev();
  const before = process.memoryUsage().rss;
  const instances = new Map();
  const sockets = [];
  const started = performance.now();

  await Promise.all(
    Array.from({ length: COUNT }, (_, idx) => {
      return new Promise((resolve, reject) => {
        const s = io(`${BASE_URL}/passenger`, {
          transports: ["websocket"],
          reconnection: false,
          extraHeaders: { origin: ORIGIN },
          auth: { token, tabId: `bench-${idx}`, appVersion: "bench" },
        });
        sockets.push(s);
        const t = setTimeout(() => reject(new Error(`timeout on socket #${idx}`)), 15_000);
        s.once("system.hello", (hello) => {
          clearTimeout(t);
          instances.set(hello.instanceId, (instances.get(hello.instanceId) ?? 0) + 1);
          resolve();
        });
        s.once("connect_error", (err) => {
          clearTimeout(t);
          reject(err);
        });
      });
    }),
  );

  const elapsedMs = Math.round(performance.now() - started);
  const after = process.memoryUsage().rss;
  const clientKbPerConn = Math.round(((after - before) / COUNT / 1024) * 10) / 10;
  const apiInstances = await fetchRssMb();

  console.log(`Подключено ${COUNT} сокетов за ${elapsedMs} мс к ${BASE_URL}`);
  console.log("Распределение по инстансам:", Object.fromEntries(instances.entries()));
  console.log(`Прирост RSS клиента: ~${clientKbPerConn} КБ/соединение`);
  if (apiInstances) {
    console.log("Живые инстансы API:", apiInstances.items?.length ?? 0);
  }

  for (const s of sockets) s.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error("Ошибка ws:bench:", err);
  process.exit(1);
});
