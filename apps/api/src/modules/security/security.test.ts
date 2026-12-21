import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { newId } from "../../platform/ids";
import { closeTestDeps, createTestDeps } from "../../test/helpers";

import { SecurityService } from "./security.service";

describe("Фаза 14: Prometheus /metrics, W3C traceparent, security headers, матрица авторизации, антифрод и приватность", () => {
  let deps: AppDeps;
  let app: App;
  let security: SecurityService;
  const passengerId = newId();
  const linkedUserId = newId();
  const adminId = "019ac000-0000-7000-8000-000000000301";
  let passengerToken = "";
  let adminToken = "";

  beforeAll(async () => {
    deps = await createTestDeps();
    security = new SecurityService(deps);
    deps.security = security;
    app = await buildApp(deps);

    for (const phone of ["+998901119401", "+998901119402"]) {
      await deps.sql`DELETE FROM payments.payments WHERE user_id IN (SELECT id FROM identity.users WHERE phone_e164 = ${phone})`;
      await deps.sql`DELETE FROM identity.users WHERE phone_e164 = ${phone}`;
    }
    await deps.sql`
      INSERT INTO identity.users (id, phone_e164, display_name, status) VALUES
        (${passengerId}, '+998901119401', 'Sec Passenger', 'active'),
        (${linkedUserId}, '+998901119402', 'Sec Linked', 'active')
    `;
    await deps.sql`
      INSERT INTO identity.user_roles (user_id, role) VALUES
        (${passengerId}, 'passenger'),
        (${linkedUserId}, 'passenger')
    `;

    const pLogin = await app.inject({
      method: "POST",
      url: "/api/v1/dev/auth/login-as",
      payload: { userId: passengerId, deviceName: "sec-test" },
    });
    passengerToken = pLogin.json().accessToken;

    const aLogin = await app.inject({
      method: "POST",
      url: "/api/v1/dev/auth/login-as",
      payload: { userId: adminId, deviceName: "sec-admin" },
    });
    adminToken = aLogin.json().accessToken;
  });

  afterAll(async () => {
    await deps.sql`DELETE FROM privacy.data_exports WHERE user_id IN (${passengerId}, ${linkedUserId})`;
    await deps.sql`DELETE FROM privacy.deletion_requests WHERE user_id IN (${passengerId}, ${linkedUserId})`;
    await deps.sql`DELETE FROM risk.device_fingerprints WHERE user_id IN (${passengerId}, ${linkedUserId})`;
    await deps.sql`DELETE FROM risk.signals WHERE subject_id IN (${passengerId}, ${linkedUserId})`;
    await deps.sql`DELETE FROM risk.cases WHERE subject_id IN (${passengerId}, ${linkedUserId})`;
    await deps.sql`DELETE FROM identity.sessions WHERE user_id IN (${passengerId}, ${linkedUserId})`;
    await deps.sql`DELETE FROM identity.auth_events WHERE user_id IN (${passengerId}, ${linkedUserId})`;
    await deps.sql`DELETE FROM identity.user_roles WHERE user_id IN (${passengerId}, ${linkedUserId})`;
    await deps.sql`DELETE FROM identity.users WHERE id IN (${passengerId}, ${linkedUserId})`;
    await app.close();
    await closeTestDeps(deps);
  });

  it("W3C traceparent, security headers и Prometheus /metrics (RED-метрики + низкая кардинальность)", async () => {
    const incomingTrace = "4bf92f3577b34da6a3ce929d0e0e4736";
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/meta",
      headers: { traceparent: `00-${incomingTrace}-00f067aa0ba902b7-01` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-trace-id"]).toBe(incomingTrace);
    expect(String(res.headers.traceparent)).toMatch(new RegExp(`^00-${incomingTrace}-[0-9a-f]{16}-01$`));
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(String(res.headers["permissions-policy"])).toContain("geolocation=(self)");

    const metricsRes = await app.inject({ method: "GET", url: "/metrics" });
    expect(metricsRes.statusCode).toBe(200);
    expect(String(metricsRes.headers["content-type"])).toContain("text/plain");
    const body = metricsRes.body;
    expect(body).toContain("# TYPE http_requests_total counter");
    expect(body).toContain('http_requests_total{method="GET",route="/api/v1/meta",status="200"}');
    expect(body).toContain("# TYPE http_request_duration_seconds histogram");
    expect(body).toContain("taxi_invariants_ok 1");
  });

  it("матрица авторизации: /admin/* закрыты для анонима (401) и пассажира (403); /dev/* выключены в production (404)", async () => {
    const adminPaths = [
      "/api/v1/admin/security/audit",
      "/api/v1/admin/risk/cases",
      "/api/v1/admin/dispatch/metrics",
      "/api/v1/admin/dispatch/batches",
    ];
    for (const url of adminPaths) {
      const anon = await app.inject({ method: "GET", url });
      expect(anon.statusCode).toBe(401);
      const asPassenger = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${passengerToken}` },
      });
      expect(asPassenger.statusCode).toBe(403);
    }

    // Проверка production-режима: /api/v1/dev/* не регистрируется, CSP включён
    const prodDeps = await createTestDeps({ config: { ...deps.config, appEnv: "production" } });
    const prodApp = await buildApp(prodDeps);
    try {
      const devRes = await prodApp.inject({ method: "GET", url: "/api/v1/dev/flags" });
      expect(devRes.statusCode).toBe(404);
      const metaRes = await prodApp.inject({ method: "GET", url: "/api/v1/meta" });
      expect(metaRes.statusCode).toBe(200);
      expect(String(metaRes.headers["content-security-policy"])).toContain("worker-src 'self' blob:");
    } finally {
      await prodApp.close();
      await closeTestDeps(prodDeps);
    }
  });

  it("антифрод: сигналы открывают кейс, WITH RECURSIVE находит кластер устройств, resolve пишет в append-only ops.admin_audit", async () => {
    // Общий отпечаток устройства связывает passengerId и linkedUserId
    const sharedHash = `fp-${newId()}`;
    await security.registerDeviceFingerprint(passengerId, sharedHash);
    await security.registerDeviceFingerprint(linkedUserId, sharedHash);

    const clusterRes = await app.inject({
      method: "GET",
      url: `/api/v1/admin/risk/linked/${passengerId}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(clusterRes.statusCode).toBe(200);
    const clusterIds = clusterRes.json().cluster.map((c: { userId: string }) => c.userId);
    expect(clusterIds).toContain(passengerId);
    expect(clusterIds).toContain(linkedUserId);

    // 2 сигнала (40 + 30 = 70 >= 50) открывают кейс
    const s1 = await app.inject({
      method: "POST",
      url: "/api/v1/dev/risk/signal",
      payload: { subjectType: "user", subjectId: passengerId, rule: "promo_multiaccount" },
    });
    expect(s1.statusCode).toBe(200);
    expect(s1.json().caseId).toBeNull();

    const s2 = await app.inject({
      method: "POST",
      url: "/api/v1/dev/risk/signal",
      payload: { subjectType: "user", subjectId: passengerId, rule: "cancel_abuse" },
    });
    expect(s2.statusCode).toBe(200);
    const caseId = s2.json().caseId as string;
    expect(caseId).toBeTruthy();

    // Админ закрывает кейс → пишется append-only аудит
    const resolveRes = await app.inject({
      method: "POST",
      url: `/api/v1/admin/risk/cases/${caseId}/resolve`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { verdict: "legit", actionTaken: "none", notes: "Тестовый разбор" },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json().status).toBe("resolved");

    const auditRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/security/audit?limit=5",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(auditRes.statusCode).toBe(200);
    const items = auditRes.json().items as Array<{ id: string; target_id: string }>;
    const found = items.find((i) => i.target_id === caseId);
    expect(found).toBeTruthy();

    // Проверяем на уровне БД, что ops.admin_audit нельзя удалить (триггер append-only!)
    await expect(deps.sql`DELETE FROM ops.admin_audit WHERE id = ${Number(found?.id)}`).rejects.toThrow(/append-only/);
  });

  it("приватность: экспорт своих данных и отложенное удаление аккаунта с отменой", async () => {
    const exp = await app.inject({
      method: "POST",
      url: "/api/v1/me/data-export",
      headers: { authorization: `Bearer ${passengerToken}` },
    });
    expect(exp.statusCode).toBe(202);
    expect(exp.json().payload.profile.id).toBe(passengerId);

    const del = await app.inject({
      method: "POST",
      url: "/api/v1/me/delete-account",
      headers: { authorization: `Bearer ${passengerToken}` },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().status).toBe("pending");

    const cancel = await app.inject({
      method: "DELETE",
      url: "/api/v1/me/delete-account",
      headers: { authorization: `Bearer ${passengerToken}` },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe("cancelled");
  });
});
