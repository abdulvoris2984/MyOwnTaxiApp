import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { newId } from "../../platform/ids";
import { closeTestDeps, createTestDeps } from "../../test/helpers";

const ROOT = resolve(import.meta.dirname, "../../../../..");

describe("Фаза 15: PWA манифест/SW, Web Push подписки, 426 Upgrade Required и production-инфраструктура", () => {
  let deps: AppDeps;
  let app: App;
  const userId = newId();
  let token = "";

  beforeAll(async () => {
    deps = await createTestDeps();
    app = await buildApp(deps);
    await deps.sql`DELETE FROM payments.payments WHERE user_id IN (SELECT id FROM identity.users WHERE phone_e164 = '+998901119501')`;
    await deps.sql`DELETE FROM identity.users WHERE phone_e164 = '+998901119501'`;
    await deps.sql`
      INSERT INTO identity.users (id, phone_e164, display_name, status)
      VALUES (${userId}, '+998901119501', 'PWA Tester', 'active')
    `;
    await deps.sql`INSERT INTO identity.user_roles (user_id, role) VALUES (${userId}, 'passenger')`;
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/dev/auth/login-as",
      payload: { userId, deviceName: "pwa-test" },
    });
    token = login.json().accessToken;
  });

  afterAll(async () => {
    await deps.sql`DELETE FROM realtime.push_subscriptions WHERE user_id = ${userId}`;
    await deps.sql`DELETE FROM identity.sessions WHERE user_id = ${userId}`;
    await deps.sql`DELETE FROM identity.auth_events WHERE user_id = ${userId}`;
    await deps.sql`DELETE FROM identity.user_roles WHERE user_id = ${userId}`;
    await deps.sql`DELETE FROM identity.users WHERE id = ${userId}`;
    await app.close();
    await closeTestDeps(deps);
  });

  it("Web Push подписки: POST → GET → DELETE + проверка 426 UPGRADE_REQUIRED для устаревшего X-App-Version", async () => {
    const endpoint = `https://push.example.invalid/sub/${newId()}`;
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/me/push-subscriptions",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        ns: "passenger",
        endpoint,
        keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQ", auth: "tBHItJI5svbpez7KI4CCXg" },
      },
    });
    expect(createRes.statusCode).toBe(201);

    const listRes = await app.inject({
      method: "GET",
      url: "/api/v1/me/push-subscriptions",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().items.some((s: { endpoint: string }) => s.endpoint === endpoint)).toBe(true);

    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/me/push-subscriptions",
      headers: { authorization: `Bearer ${token}` },
      payload: { endpoint },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);

    // Проверка окна совместимости клиентов: версия 0.9.0 → 426 UPGRADE_REQUIRED, версия 1.0.0 → 200
    const oldClient = await app.inject({
      method: "GET",
      url: "/api/v1/meta",
      headers: { "x-app-version": "0.9.0" },
    });
    expect(oldClient.statusCode).toBe(426);
    expect(oldClient.json().error.code).toBe("UPGRADE_REQUIRED");

    const okClient = await app.inject({
      method: "GET",
      url: "/api/v1/meta",
      headers: { "x-app-version": "1.0.0" },
    });
    expect(okClient.statusCode).toBe(200);
  });

  it("PWA манифест, Service Worker (network-only для /api/), Dockerfiles (non-root + healthcheck), Caddyfile и CI", () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, "apps/web/public/manifest.webmanifest"), "utf8"));
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(1);
    expect(manifest.shortcuts.length).toBeGreaterThanOrEqual(2);

    const sw = readFileSync(resolve(ROOT, "apps/web/public/sw.js"), "utf8");
    expect(sw).toContain('url.pathname.startsWith("/api/")');
    expect(sw).toContain("SKIP_WAITING");
    expect(sw).toContain('self.addEventListener("push"');

    const apiDocker = readFileSync(resolve(ROOT, "infra/docker/api.Dockerfile"), "utf8");
    expect(apiDocker).toContain("USER node");
    expect(apiDocker).toContain("HEALTHCHECK");

    const webDocker = readFileSync(resolve(ROOT, "infra/docker/web.Dockerfile"), "utf8");
    expect(webDocker).toContain("nginx:1.27-alpine");

    const composeProd = readFileSync(resolve(ROOT, "infra/compose.prod.yml"), "utf8");
    expect(composeProd).toContain("api-1:");
    expect(composeProd).toContain("api-2:");
    expect(composeProd).toContain("dispatch-worker:");
    expect(composeProd).toContain("restart: unless-stopped");

    const caddy = readFileSync(resolve(ROOT, "infra/Caddyfile"), "utf8");
    expect(caddy).toContain("health_uri /health/ready");

    const ci = readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("npm run lint");
    expect(ci).toContain("npm run typecheck");
    expect(ci).toContain("npm run build");
  });
});
