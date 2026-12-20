import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AdminDriverDetails,
  AdminDriverList,
  DriverDocument,
  DriverProfile,
  ErrorEnvelope,
  RefreshResponse,
} from "@taxi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "../../deps";
import { FixedClock } from "../../platform/clock";
import { newId } from "../../platform/ids";
import { GPS_MARKER, jpegWithExif, multipartBody, pngWithText, tinyPdf } from "../../test/fixtures";
import { bearerFor, buildApp, closeTestDeps, createTestDeps } from "../../test/helpers";
import { jpegHasExif } from "./documents";
import { DriversService } from "./drivers.service";
import { LocalFileStorage } from "./storage";

const ADMIN = "019ac000-0000-7000-8000-000000000301";
const TEST_PHONE_PREFIX = "+998906";
const errCode = (res: { json(): unknown }) => ErrorEnvelope.parse(res.json()).error.code;
type Headers = { authorization: string };

describe("Фаза 4: онбординг водителя, документы, проверка админом, конфликты версий", () => {
  let deps: AppDeps;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let clock: FixedClock;
  let uploadsDir: string;
  let admin: Headers;
  // Номер с уникальными цифрами на прогон: «01 T ddd TT» не пересекается с сидами
  const plateDigits = String(100 + Math.floor(Math.random() * 900));
  const plateCyr = `01 Т ${plateDigits} ТТ`;
  const plateLat = `01T${plateDigits}TT`;

  async function createPassenger(): Promise<string> {
    const id = newId();
    const phone = `${TEST_PHONE_PREFIX}${String(Math.floor(Math.random() * 1_000_000)).padStart(6, "0")}`;
    await deps.sql`insert into identity.users (id, phone_e164, display_name, status, created_at, updated_at)
                   values (${id}::uuid, ${phone}, 'Тест Водитель', 'active', ${clock.now()}, ${clock.now()})`;
    await deps.sql`insert into identity.user_roles (user_id, role, granted_at) values (${id}::uuid, 'passenger', ${clock.now()})`;
    return id;
  }

  /** Вход через dev-кнопку: Bearer + refresh-cookie (нужен, чтобы получить токен с новой ролью). */
  async function loginWithCookie(userId: string) {
    const res = await app.inject({ method: "POST", url: "/api/v1/dev/auth/login-as", payload: { userId } });
    const cookie = res.cookies.find((c) => c.name === "refresh")?.value as string;
    return { headers: { authorization: `Bearer ${res.json().accessToken}` }, cookie };
  }

  async function refreshHeaders(cookie: string): Promise<Headers> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      payload: {},
      cookies: { refresh: cookie },
    });
    expect(res.statusCode).toBe(200);
    return { authorization: `Bearer ${RefreshResponse.parse(res.json()).accessToken}` };
  }

  const upload = (headers: Headers, fields: Record<string, string>, file: Parameters<typeof multipartBody>[1]) => {
    const body = multipartBody(fields, file);
    return app.inject({
      method: "POST",
      url: "/api/v1/driver/documents",
      payload: body.payload,
      headers: { ...headers, ...body.headers },
    });
  };

  /** Водитель с полностью заполненной заявкой (draft), готовой к отправке. */
  async function completeDriver(plate: string) {
    const userId = await createPassenger();
    const { cookie, headers: passengerHeaders } = await loginWithCookie(userId);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/driver/profile",
      headers: passengerHeaders,
      payload: {
        firstName: "Азиз",
        lastName: "Каримов",
        licenseNumber: `AA${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`,
        licenseExpiresAt: "2030-06-01",
      },
    });
    expect(created.statusCode).toBe(201);
    const headers = await refreshHeaders(cookie);
    const car = await app.inject({
      method: "POST",
      url: "/api/v1/driver/vehicles",
      headers,
      payload: {
        make: "Chevrolet",
        model: "Cobalt",
        color: "белый",
        year: 2022,
        plate,
        seats: 4,
        requestedClass: "econom",
      },
    });
    expect(car.statusCode).toBe(201);
    for (const kind of ["license_front", "license_back", "vehicle_registration"]) {
      expect(
        (await upload(headers, { kind }, { name: "doc.pdf", contentType: "application/pdf", content: tinyPdf() }))
          .statusCode,
      ).toBe(201);
    }
    return {
      userId,
      headers,
      profile: DriverProfile.parse(
        (await app.inject({ method: "GET", url: "/api/v1/driver/profile", headers })).json(),
      ),
    };
  }

  beforeAll(async () => {
    clock = new FixedClock(new Date("2026-12-15T06:00:00.000Z"));
    uploadsDir = await mkdtemp(join(tmpdir(), "taxi-uploads-"));
    const base = await createTestDeps({ clock });
    deps = { ...base, drivers: new DriversService(base, new LocalFileStorage(uploadsDir)) };
    app = await buildApp(deps);
    await app.ready();
    await deps.sql`delete from identity.users where phone_e164 like ${`${TEST_PHONE_PREFIX}%`}`;
    admin = await bearerFor(app, ADMIN);
  });

  afterAll(async () => {
    await deps.sql`delete from identity.users where phone_e164 like ${`${TEST_PHONE_PREFIX}%`}`;
    await deps.redis.del("lock:job:driver-documents-expiry");
    await app.close();
    await closeTestDeps(deps);
    await rm(uploadsDir, { recursive: true, force: true });
  });

  it("полный путь: профиль → роль driver после refresh → машина (кириллица в номере) → документы → проверка → одобрение", async () => {
    const userId = await createPassenger();
    const { cookie, headers: passenger } = await loginWithCookie(userId);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/driver/profile",
      headers: passenger,
      payload: { firstName: "Азиз", lastName: "Каримов", licenseNumber: "af 1234567", licenseExpiresAt: "2031-03-01" },
    });
    expect(created.statusCode).toBe(201);
    const draft = DriverProfile.parse(created.json());
    expect(draft).toMatchObject({ status: "draft", version: 1, licenseNumberLast4: "4567" });
    expect(draft.missing).toEqual(expect.arrayContaining(["vehicle", "document:license_front"]));

    // В старом токене роли driver нет — нужен refresh (роли перечитываются из БД)
    const stale = await app.inject({ method: "GET", url: "/api/v1/driver/profile", headers: passenger });
    expect(stale.statusCode).toBe(403);
    const driver = await refreshHeaders(cookie);
    expect((await app.inject({ method: "GET", url: "/api/v1/driver/profile", headers: driver })).statusCode).toBe(200);

    // Отправить пустую заявку нельзя
    const early = await app.inject({
      method: "POST",
      url: "/api/v1/driver/profile/submit",
      headers: driver,
      payload: { version: 1 },
    });
    expect(early.statusCode).toBe(422);
    expect(errCode(early)).toBe("PROFILE_INCOMPLETE");

    // Машина: номер набран кириллицей → нормализован в латиницу
    const car = await app.inject({
      method: "POST",
      url: "/api/v1/driver/vehicles",
      headers: driver,
      payload: {
        make: "Chevrolet",
        model: "Cobalt",
        color: "белый",
        year: 2021,
        plate: plateCyr,
        seats: 4,
        requestedClass: "econom",
      },
    });
    expect(car.statusCode).toBe(201);
    const withCar = DriverProfile.parse(car.json());
    expect(withCar.vehicles[0]).toMatchObject({
      plateNormalized: plateLat,
      plateDisplay: `01 T ${plateDigits} TT`,
      isCurrent: true,
    });

    const old = await app.inject({
      method: "POST",
      url: "/api/v1/driver/vehicles",
      headers: driver,
      payload: {
        make: "Kia",
        model: "K5",
        color: "чёрный",
        year: 2012,
        plate: "01 Q 111 QQ",
        seats: 4,
        requestedClass: "business",
      },
    });
    expect(old.statusCode).toBe(422);
    expect(errCode(old)).toBe("VEHICLE_CLASS_NOT_ALLOWED");
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/driver/vehicles",
      headers: driver,
      payload: {
        make: "Kia",
        model: "Rio",
        color: "серый",
        year: 2022,
        plate: "A 123 BC 77",
        seats: 4,
        requestedClass: "econom",
      },
    });
    expect(errCode(bad)).toBe("PLATE_INVALID");

    // Документы: JPEG с EXIF → метаданные вырезаны; PNG; PDF
    const front = await upload(
      driver,
      { kind: "license_front", expiresAt: "2031-03-01" },
      { name: "IMG_0001.jpg", contentType: "image/jpeg", content: jpegWithExif() },
    );
    expect(front.statusCode).toBe(201);
    const frontDoc = DriverDocument.parse(front.json());
    expect(frontDoc.mimeType).toBe("image/jpeg");
    const back = await upload(
      driver,
      { kind: "license_back" },
      { name: "back.png", contentType: "image/png", content: pngWithText() },
    );
    expect(back.statusCode).toBe(201);
    const reg = await upload(
      driver,
      { kind: "vehicle_registration" },
      { name: "tech.pdf", contentType: "application/pdf", content: tinyPdf() },
    );
    expect(reg.statusCode).toBe(201);

    const file = await app.inject({
      method: "GET",
      url: `/api/v1/driver/documents/${frontDoc.id}/file`,
      headers: driver,
    });
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe("image/jpeg");
    expect(file.headers["cache-control"]).toBe("private, no-store");
    expect(jpegHasExif(file.rawPayload)).toBe(false);
    expect(file.rawPayload.includes(GPS_MARKER)).toBe(false);

    // Отправка на проверку; во время проверки править нельзя
    const ready = DriverProfile.parse(
      (await app.inject({ method: "GET", url: "/api/v1/driver/profile", headers: driver })).json(),
    );
    expect(ready.missing).toEqual([]);
    const submitted = await app.inject({
      method: "POST",
      url: "/api/v1/driver/profile/submit",
      headers: driver,
      payload: { version: ready.version },
    });
    expect(submitted.statusCode).toBe(200);
    const pending = DriverProfile.parse(submitted.json());
    expect(pending.status).toBe("pending_review");
    const locked = await app.inject({
      method: "PATCH",
      url: "/api/v1/driver/profile",
      headers: driver,
      payload: { version: pending.version, firstName: "Азизбек" },
    });
    expect(errCode(locked)).toBe("PROFILE_LOCKED");
    const again = await app.inject({
      method: "POST",
      url: "/api/v1/driver/profile/submit",
      headers: driver,
      payload: { version: pending.version },
    });
    expect(again.statusCode).toBe(409);
    expect(errCode(again)).toBe("INVALID_STATE_TRANSITION");

    // Админ: видит заявку в очереди, файл документа, одобряет; устаревшая версия → 409
    const queue = AdminDriverList.parse(
      (
        await app.inject({ method: "GET", url: "/api/v1/admin/drivers?status=pending_review&limit=50", headers: admin })
      ).json(),
    );
    expect(queue.items.map((i) => i.userId)).toContain(userId);
    expect(
      (await app.inject({ method: "GET", url: `/api/v1/driver/documents/${frontDoc.id}/file`, headers: admin }))
        .statusCode,
    ).toBe(200);

    const staleApprove = await app.inject({
      method: "POST",
      url: `/api/v1/admin/drivers/${userId}/approve`,
      headers: admin,
      payload: { version: pending.version - 1, vehicleClass: "econom" },
    });
    expect(staleApprove.statusCode).toBe(409);
    expect(errCode(staleApprove)).toBe("CONCURRENT_MODIFICATION");

    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/admin/drivers/${userId}/approve`,
      headers: admin,
      payload: { version: pending.version, vehicleClass: "econom" },
    });
    expect(approved.statusCode).toBe(200);
    const details = AdminDriverDetails.parse(approved.json());
    expect(details.profile.status).toBe("approved");
    expect(details.profile.documents.every((d) => d.status === "accepted")).toBe(true);
    expect(details.events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["driver_status_changed", "role_granted"]),
    );
  });

  it("госномер уникален среди активных машин: тот же номер латиницей у другого водителя → 409 PLATE_TAKEN", async () => {
    const userId = await createPassenger();
    const { cookie, headers: passenger } = await loginWithCookie(userId);
    await app.inject({
      method: "POST",
      url: "/api/v1/driver/profile",
      headers: passenger,
      payload: { firstName: "Олим", lastName: "Юсупов" },
    });
    const driver = await refreshHeaders(cookie);
    const dup = await app.inject({
      method: "POST",
      url: "/api/v1/driver/vehicles",
      headers: driver,
      payload: {
        make: "Kia",
        model: "Rio",
        color: "серый",
        year: 2022,
        plate: plateLat.toLowerCase(),
        seats: 4,
        requestedClass: "econom",
      },
    });
    expect(dup.statusCode).toBe(409);
    expect(errCode(dup)).toBe("PLATE_TAKEN");

    const dupLicense = await app.inject({
      method: "PATCH",
      url: "/api/v1/driver/profile",
      headers: driver,
      payload: { version: 1, licenseNumber: "AF1234567" },
    });
    expect(errCode(dupLicense)).toBe("LICENSE_TAKEN");
  });

  it("загрузка: подделка под JPEG → 415, файл больше 5 МБ → 413, без файла → 400", async () => {
    const userId = await createPassenger();
    const { cookie, headers: passenger } = await loginWithCookie(userId);
    await app.inject({
      method: "POST",
      url: "/api/v1/driver/profile",
      headers: passenger,
      payload: { firstName: "Тимур", lastName: "Ахмедов" },
    });
    const driver = await refreshHeaders(cookie);

    const exe = await upload(
      driver,
      { kind: "license_front" },
      { name: "photo.jpg", contentType: "image/jpeg", content: Buffer.from("MZ\x90\x00 fake exe", "latin1") },
    );
    expect(exe.statusCode).toBe(415);
    expect(errCode(exe)).toBe("UNSUPPORTED_MEDIA_TYPE");

    const big = Buffer.alloc(5 * 1024 * 1024 + 10);
    big.set([0xff, 0xd8, 0xff], 0);
    const tooBig = await upload(
      driver,
      { kind: "license_front" },
      { name: "big.jpg", contentType: "image/jpeg", content: big },
    );
    expect(tooBig.statusCode).toBe(413);
    expect(errCode(tooBig)).toBe("PAYLOAD_TOO_LARGE");

    const noFile = await upload(driver, { kind: "license_front" }, null);
    expect(noFile.statusCode).toBe(400);
  });

  it("BOLA: чужой документ → 404 (не 403), пассажир без роли водителя → 404 по файлу", async () => {
    const owner = await completeDriver(`01 K ${plateDigits} KK`);
    const docId = owner.profile.documents[0]?.id as string;
    const other = await completeDriver(`01 M ${plateDigits} MM`);
    const foreign = await app.inject({
      method: "GET",
      url: `/api/v1/driver/documents/${docId}/file`,
      headers: other.headers,
    });
    expect(foreign.statusCode).toBe(404);
    expect(errCode(foreign)).toBe("NOT_FOUND");
    const passenger = await bearerFor(app, "019ac000-0000-7000-8000-000000000101");
    expect(
      (await app.inject({ method: "GET", url: `/api/v1/driver/documents/${docId}/file`, headers: passenger }))
        .statusCode,
    ).toBe(404);
  });

  it("два админа одобряют одну версию одновременно: успех ровно один, второй — 409", async () => {
    const d = await completeDriver(`01 X ${plateDigits} XY`);
    const sub = DriverProfile.parse(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/driver/profile/submit",
          headers: d.headers,
          payload: { version: d.profile.version },
        })
      ).json(),
    );
    const results = await Promise.all(
      [0, 1].map(() =>
        app.inject({
          method: "POST",
          url: `/api/v1/admin/drivers/${d.userId}/approve`,
          headers: admin,
          payload: { version: sub.version, vehicleClass: "econom" },
        }),
      ),
    );
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([200, 409]);
  });

  it("очередь админки листается курсором без повторов", async () => {
    const first = AdminDriverList.parse(
      (
        await app.inject({ method: "GET", url: "/api/v1/admin/drivers?status=approved&limit=2", headers: admin })
      ).json(),
    );
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = AdminDriverList.parse(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/admin/drivers?status=approved&limit=2&cursor=${first.nextCursor}`,
          headers: admin,
        })
      ).json(),
    );
    const ids = new Set([...first.items, ...second.items].map((i) => i.userId));
    expect(ids.size).toBe(first.items.length + second.items.length);
  });

  it("фоновая задача: просроченные права → водитель приостановлен (actor = system); занятая аренда → задача пропущена", async () => {
    const d = await completeDriver(`01 Y ${plateDigits} YY`);
    const sub = DriverProfile.parse(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/driver/profile/submit",
          headers: d.headers,
          payload: { version: d.profile.version },
        })
      ).json(),
    );
    await app.inject({
      method: "POST",
      url: `/api/v1/admin/drivers/${d.userId}/approve`,
      headers: admin,
      payload: { version: sub.version, vehicleClass: "econom" },
    });
    await deps.sql`update identity.driver_profiles set license_expires_at = '2026-12-14' where user_id = ${d.userId}::uuid`;

    // Другой экземпляр «держит» аренду — задача не выполняется
    await deps.redis.set("lock:job:driver-documents-expiry", "other-instance", "PX", 60_000);
    const skipped = await app.inject({ method: "POST", url: "/api/v1/dev/jobs/driver-documents-expiry/run" });
    expect(skipped.json()).toMatchObject({ acquired: false, affected: 0 });
    await deps.redis.del("lock:job:driver-documents-expiry");

    const run = await app.inject({ method: "POST", url: "/api/v1/dev/jobs/driver-documents-expiry/run" });
    expect(run.json()).toMatchObject({ acquired: true });
    expect(run.json().affected).toBeGreaterThanOrEqual(1);

    const details = AdminDriverDetails.parse(
      (await app.inject({ method: "GET", url: `/api/v1/admin/drivers/${d.userId}`, headers: admin })).json(),
    );
    expect(details.profile.status).toBe("suspended");
    const change = details.events.find((e) => e.type === "driver_status_changed" && e.meta.to === "suspended");
    expect(change?.meta.actor).toBe("system");

    // Восстановить с просроченными документами нельзя
    const reinstate = await app.inject({
      method: "POST",
      url: `/api/v1/admin/drivers/${d.userId}/reinstate`,
      headers: admin,
      payload: { version: details.profile.version },
    });
    expect(reinstate.statusCode).toBe(422);
  });
});
