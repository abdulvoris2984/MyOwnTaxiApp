# ADR 0070: PWA, стратегии кэширования Service Worker и Screen Wake Lock

**Статус:** Принято (Фаза 15)

## Контекст

Приложение должно устанавливаться на телефон как PWA, работать со стабильным app shell при кратковременной потере сети и не гасить экран водителя на линии, при этом категорически нельзя кэшировать персональные или реалтайм-ответы API.

## Решение

1. Добавлен валидный `manifest.webmanifest` (`display: standalone`, maskable SVG-иконка, shortcuts на `/passenger` и `/driver`) и Service Worker `apps/web/public/sw.js`:
   - `/api/*`, `/socket.io/*`, `/metrics`, `/health/*` — строго `network-only` (никогда не попадают в Cache Storage);
   - `/assets/*` (хешированные чанки Vite) — `cache-first` с версионированным именем кэша `taxi-static-v1`;
   - навигация SPA — `network-first` с fallback на кэшированный app shell;
   - обновление без «зависших» версий через `SKIP_WAITING` + `PwaBanner`.
2. На экране водителя подключён Screen Wake Lock API (`useWakeLock`) с автоматическим восстановлением на `visibilitychange`.
3. Все тяжёлые экраны переведены на `React.lazy` + `<Suspense>` (code-splitting), снижая размер начального JS-бандла.
4. Добавлены Web Push подписки (`realtime.push_subscriptions`) и проверка окна совместимости `X-App-Version` (`426 UPGRADE_REQUIRED`).

## Последствия

- Фоновая геолокация при полностью заблокированном экране остаётся ограничением веб-платформы (для продакшн-водителей потребовался бы Capacitor / React Native поверх тех же API-контрактов).
