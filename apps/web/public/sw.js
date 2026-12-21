/**
 * Service Worker для PWA (Фаза 15).
 * Правила кэширования:
 * - /api/* и /metrics: СТРОГО network-only (персональные и реалтайм-данные никогда не кэшируются!)
 * - /assets/*, /icon.svg, /manifest.webmanifest: cache-first с версионированием кэша
 * - навигация (HTML): network-first с откатом на кэшированный app shell
 */
const SHELL_CACHE = "taxi-shell-v1";
const STATIC_CACHE = "taxi-static-v1";
const SHELL_URLS = ["/", "/manifest.webmanifest", "/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS)));
});

self.addEventListener("activate", (event) => {
  const valid = new Set([SHELL_CACHE, STATIC_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !valid.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  // КРИТИЧНО: API, WebSocket и метрики никогда не кэшируем (network-only)
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/socket.io") ||
    url.pathname.startsWith("/metrics") ||
    url.pathname.startsWith("/health")
  ) {
    return;
  }

  // Статика с хешами в именах (/assets/*) — cache-first
  if (url.origin === self.location.origin && (url.pathname.startsWith("/assets/") || url.pathname === "/icon.svg")) {
    event.respondWith(
      caches.open(STATIC_CACHE).then(async (cache) => {
        const hit = await cache.match(request);
        if (hit) return hit;
        const res = await fetch(request);
        if (res.ok) cache.put(request, res.clone());
        return res;
      }),
    );
    return;
  }

  // Навигация SPA — network-first с откатом на кэшированный app shell
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put("/", copy));
          }
          return res;
        })
        .catch(() => caches.match("/").then((r) => r || new Response("Офлайн: нет связи с сервером", { status: 503 }))),
    );
  }
});

self.addEventListener("push", (event) => {
  let data = { title: "YandexClone Taxi", body: "Новое событие по поездке", url: "/" };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    // fallback text
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/icon.svg",
      badge: "/icon.svg",
      data: { url: data.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
