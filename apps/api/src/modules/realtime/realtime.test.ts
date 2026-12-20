import type { AckResponse, RealtimeEnvelope, SystemHelloPayload } from "@taxi/contracts";
import { type Socket as ClientSocket, io as createIoClient } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { newId } from "../../platform/ids";
import { buildApp, closeTestDeps, createTestDeps, scanAll } from "../../test/helpers";
import { RealtimeService } from "./realtime.service";

const SEED_USERS = {
  passenger: "019ac000-0000-7000-8000-000000000101",
  driverApproved: "019ac000-0000-7000-8000-000000000201",
  admin: "019ac000-0000-7000-8000-000000000301",
} as const;

const ALLOWED_ORIGIN = "http://passenger.localhost:5173";

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 4_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`Timeout waiting for event "${event}"`));
    }, timeoutMs);
    const onEvent = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, onEvent);
  });
}

function connectSocket(
  baseUrl: string,
  ns: "passenger" | "driver" | "admin",
  auth: Record<string, unknown>,
  origin = ALLOWED_ORIGIN,
): ClientSocket {
  return createIoClient(`${baseUrl}/${ns}`, {
    transports: ["websocket"],
    reconnection: false,
    extraHeaders: { origin },
    auth,
  });
}

describe("Фаза 5: WebSocket + Socket.IO, Redis adapter (2 инстанса), досылка, resync, идемпотентность и presence", () => {
  let deps1: AppDeps;
  let deps2: AppDeps;
  let app1: Awaited<ReturnType<typeof buildApp>>;
  let app2: Awaited<ReturnType<typeof buildApp>>;
  let rt1: RealtimeService;
  let rt2: RealtimeService;
  let url1 = "";
  let url2 = "";

  async function loginAs(app: Awaited<ReturnType<typeof buildApp>>, userId: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/dev/auth/login-as",
      payload: { userId, deviceName: "ws-test" },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { accessToken: string }).accessToken;
  }

  beforeAll(async () => {
    deps1 = await createTestDeps();
    deps1.config = {
      ...deps1.config,
      instanceId: "api-test-1",
      realtime: { ...deps1.config.realtime, presenceGraceMs: 400, redisAdapter: true },
    };
    deps2 = await createTestDeps();
    deps2.config = {
      ...deps2.config,
      instanceId: "api-test-2",
      realtime: { ...deps2.config.realtime, presenceGraceMs: 400, redisAdapter: true },
    };

    // Чистим тестовые rt:* ключи перед прогоном
    const oldKeys = await scanAll(deps1.redis, "rt:*");
    if (oldKeys.length > 0) await deps1.redis.del(...oldKeys);

    // Поднимаем два настоящих инстанса API на случайных локальных портах с общим Redis Adapter
    const { AuthService, DriversService, LocalFileStorage, loadJwtKeyStore, DevInboxSmsSender } = await import(
      "../identity"
    );
    const jwtKeys = loadJwtKeyStore(deps1.config, deps1.log);
    const sms1 = new DevInboxSmsSender(deps1);
    const auth1 = new AuthService({ ...deps1, jwtKeys, sms: sms1 });
    const drivers1 = new DriversService(deps1, new LocalFileStorage(deps1.config.uploadsDir));
    rt1 = new RealtimeService(deps1, auth1, drivers1);
    app1 = await buildApp({ ...deps1, jwtKeys, sms: sms1, auth: auth1, drivers: drivers1, realtime: rt1 });

    const sms2 = new DevInboxSmsSender(deps2);
    const auth2 = new AuthService({ ...deps2, jwtKeys, sms: sms2 });
    const drivers2 = new DriversService(deps2, new LocalFileStorage(deps2.config.uploadsDir));
    rt2 = new RealtimeService(deps2, auth2, drivers2);
    app2 = await buildApp({ ...deps2, jwtKeys, sms: sms2, auth: auth2, drivers: drivers2, realtime: rt2 });

    await rt1.attach(app1.server);
    await rt2.attach(app2.server);
    url1 = await app1.listen({ host: "127.0.0.1", port: 0 });
    url2 = await app2.listen({ host: "127.0.0.1", port: 0 });
  });

  afterAll(async () => {
    await app1?.close();
    await app2?.close();
    await closeTestDeps(deps1);
    await closeTestDeps(deps2);
  });

  it("отклоняет подключение без токена (TOKEN_MISSING), чужую роль (FORBIDDEN) и чужой Origin (CSWSH)", async () => {
    const sNoToken = connectSocket(url1, "passenger", {});
    const errNoToken = await waitForEvent<Error & { data?: { code?: string } }>(sNoToken, "connect_error");
    expect(errNoToken.data?.code).toBe("TOKEN_MISSING");
    sNoToken.disconnect();

    const passengerToken = await loginAs(app1, SEED_USERS.passenger);
    const sWrongRole = connectSocket(url1, "admin", { token: passengerToken });
    const errWrongRole = await waitForEvent<Error & { data?: { code?: string } }>(sWrongRole, "connect_error");
    expect(errWrongRole.data?.code).toBe("FORBIDDEN");
    sWrongRole.disconnect();

    const sBadOrigin = connectSocket(url1, "passenger", { token: passengerToken }, "http://127.0.0.1:8000");
    const errOrigin = await waitForEvent<Error>(sBadOrigin, "connect_error");
    expect(errOrigin).toBeTruthy();
    sBadOrigin.disconnect();
  });

  it("Redis adapter: событие, опубликованное на api-2, доходит до сокета, подключённого к api-1", async () => {
    const token = await loginAs(app1, SEED_USERS.passenger);
    const socket = connectSocket(url1, "passenger", { token });
    try {
      const hello = await waitForEvent<SystemHelloPayload>(socket, "system.hello");
      expect(hello.instanceId).toBe("api-test-1");

      const noticePromise = waitForEvent<RealtimeEnvelope>(socket, "system.notice");
      const env = await rt2.publishToUser(
        "passenger",
        SEED_USERS.passenger,
        "system.notice",
        { level: "info", text: "Межинстансная доставка через Redis Pub/Sub" },
        { durable: true },
      );

      const received = await noticePromise;
      expect(received.id).toBe(env?.id);
      expect(received.seq).toBe(env?.seq);
      expect(received.data.text).toBe("Межинстансная доставка через Redis Pub/Sub");
    } finally {
      socket.disconnect();
    }
  });

  it("досылка (replay) после офлайна и system.resync.required после обрезки потока", async () => {
    const token = await loginAs(app1, SEED_USERS.driverApproved);
    const s1 = connectSocket(url1, "driver", { token }, "http://driver.localhost:5173");
    const hello1 = await waitForEvent<SystemHelloPayload>(s1, "system.hello");
    const lastSeenSeq = hello1.streamSeq;
    s1.disconnect();

    // Водитель в офлайне — прилетают 3 важных события (одно через api-1, два через api-2)
    await rt1.publishToUser("driver", SEED_USERS.driverApproved, "system.notice", { level: "info", text: "msg-1" });
    await rt2.publishToUser("driver", SEED_USERS.driverApproved, "system.notice", { level: "info", text: "msg-2" });
    await rt2.publishToUser("driver", SEED_USERS.driverApproved, "system.notice", { level: "info", text: "msg-3" });

    // Переподключаемся уже ко второму инстансу api-2 с lastSeq
    const s2 = connectSocket(url2, "driver", { token, lastSeq: lastSeenSeq }, "http://driver.localhost:5173");
    const replayed: RealtimeEnvelope[] = [];
    s2.on("system.notice", (e: RealtimeEnvelope) => replayed.push(e));
    const hello2 = await waitForEvent<SystemHelloPayload>(s2, "system.hello");
    expect(hello2.instanceId).toBe("api-test-2");
    expect(hello2.resumed).toBe(true);

    await new Promise((r) => setTimeout(r, 150));
    expect(replayed.map((e) => e.data.text)).toEqual(["msg-1", "msg-2", "msg-3"]);
    expect(replayed.map((e) => e.seq)).toEqual([lastSeenSeq + 1, lastSeenSeq + 2, lastSeenSeq + 3]);
    const latestSeq = replayed[2]?.seq ?? 0;
    s2.disconnect();

    // Теперь обрезаем поток и шлём новое событие → при переподключении должен прийти system.resync.required
    await rt1.trimStreamForDev("driver", SEED_USERS.driverApproved, 0);
    await rt1.publishToUser("driver", SEED_USERS.driverApproved, "system.notice", {
      level: "info",
      text: "after-trim",
    });
    await rt1.trimStreamForDev("driver", SEED_USERS.driverApproved, 0);

    const s3 = connectSocket(url1, "driver", { token, lastSeq: latestSeq }, "http://driver.localhost:5173");
    const resyncPromise = waitForEvent<{ stream: string; reason: string }>(s3, "system.resync.required");
    const hello3 = await waitForEvent<SystemHelloPayload>(s3, "system.hello");
    expect(hello3.resumed).toBe(false);
    const resync = await resyncPromise;
    expect(resync.reason).toBe("expired");
    s3.disconnect();

    // Клиент восстанавливается через REST-снимок
    const snapRes = await app1.inject({
      method: "GET",
      url: "/api/v1/me/realtime/snapshot?ns=driver",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(snapRes.statusCode).toBe(200);
    const snap = snapRes.json() as { seq: number; driverProfile: { status: string } | null };
    expect(snap.seq).toBeGreaterThanOrEqual(latestSeq + 1);
    expect(snap.driverProfile?.status).toBe("approved");
  });

  it("команды C→S: идемпотентность по commandId (кэш rt:cmd) и синхронизация часов system.time.sync", async () => {
    const token = await loginAs(app1, SEED_USERS.passenger);
    const socket = connectSocket(url1, "passenger", { token });
    try {
      await waitForEvent<SystemHelloPayload>(socket, "system.hello");

      const syncAck = (await socket.timeout(3_000).emitWithAck("system.time.sync", {
        commandId: newId(),
      })) as AckResponse;
      expect(syncAck.ok).toBe(true);
      if (syncAck.ok) expect(typeof syncAck.result.serverTime).toBe("string");

      const cmdId = newId();
      const first = (await socket.timeout(3_000).emitWithAck("dev.echo", {
        commandId: cmdId,
        text: "первый вызов",
      })) as AckResponse;
      const duplicate = (await socket.timeout(3_000).emitWithAck("dev.echo", {
        commandId: cmdId,
        text: "изменённый текст с тем же commandId",
      })) as AckResponse;

      expect(first.ok).toBe(true);
      expect(duplicate).toEqual(first);
    } finally {
      socket.disconnect();
    }
  });

  it("отзыв сессии на api-2 мгновенно шлёт session.revoked и отключает WS на api-1", async () => {
    const token1 = await loginAs(app1, SEED_USERS.passenger);
    const token2 = await loginAs(app2, SEED_USERS.passenger);

    const s1 = connectSocket(url1, "passenger", { token: token1 });
    await waitForEvent<SystemHelloPayload>(s1, "system.hello");

    const revokedPromise = waitForEvent<{ reason: string }>(s1, "session.revoked");
    const disconnectPromise = waitForEvent<string>(s1, "disconnect");

    // С сессии #2 на api-2 жмём «выйти на остальных устройствах»
    const res = await app2.inject({
      method: "POST",
      url: "/api/v1/me/sessions/revoke-others",
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(res.statusCode).toBe(200);

    const revoked = await revokedPromise;
    expect(revoked.reason).toBe("user_revoked");
    await disconnectPromise;
    expect(s1.connected).toBe(false);
  });

  it("долговременные уведомления: notifyUser пишет в БД, шлёт по WS, а read-all обнуляет счётчик", async () => {
    const token = await loginAs(app1, SEED_USERS.driverApproved);
    const socket = connectSocket(url1, "driver", { token }, "http://driver.localhost:5173");
    try {
      await waitForEvent<SystemHelloPayload>(socket, "system.hello");
      const notifPromise = waitForEvent<RealtimeEnvelope>(socket, "notification.created");

      const created = await rt2.notifyUser("driver", SEED_USERS.driverApproved, {
        kind: "driver_profile_approved",
        title: "Профиль водителя одобрен",
        body: "Добро пожаловать на линию в Ташкенте",
      });

      const live = await notifPromise;
      expect(live.data.notificationId).toBe(created.notificationId);

      const listRes = await app1.inject({
        method: "GET",
        url: "/api/v1/me/notifications?ns=driver",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(listRes.statusCode).toBe(200);
      const list = listRes.json() as { items: Array<{ id: string }>; unreadCount: number };
      expect(list.items.some((i) => i.id === created.notificationId)).toBe(true);
      expect(list.unreadCount).toBeGreaterThanOrEqual(1);

      const readAllRes = await app1.inject({
        method: "POST",
        url: "/api/v1/me/notifications/read-all",
        headers: { authorization: `Bearer ${token}` },
        payload: { ns: "driver" },
      });
      expect(readAllRes.statusCode).toBe(204);

      const afterRes = await app1.inject({
        method: "GET",
        url: "/api/v1/me/notifications?ns=driver",
        headers: { authorization: `Bearer ${token}` },
      });
      expect((afterRes.json() as { unreadCount: number }).unreadCount).toBe(0);
    } finally {
      socket.disconnect();
    }
  });

  it("защита от флуда: >45 событий в пачке отключают только нарушителя", async () => {
    const token = await loginAs(app1, SEED_USERS.passenger);
    const bad = connectSocket(url1, "passenger", { token });
    const good = connectSocket(url1, "passenger", { token });
    try {
      await Promise.all([waitForEvent(bad, "system.hello"), waitForEvent(good, "system.hello")]);
      const disconnected = waitForEvent<string>(bad, "disconnect");
      for (let i = 0; i < 50; i++) {
        bad.emit("unknown.flood", { i });
      }
      await disconnected;
      expect(bad.connected).toBe(false);
      expect(good.connected).toBe(true);
    } finally {
      bad.disconnect();
      good.disconnect();
    }
  });
});
