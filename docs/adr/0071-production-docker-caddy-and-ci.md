# ADR 0071: Production Multi-Stage Docker, Caddy Active Health Checks и CI

**Статус:** Принято (Фаза 15)

## Контекст

Для воспроизводимого деплоя без простоя (rolling updates) нужны минимальные безопасные контейнеры, балансировка с проверкой готовности и автоматический CI-конвейер.

## Решение

1. Созданы многоэтапные образы `infra/docker/api.Dockerfile` (non-root `USER node`, `--enable-source-maps`, `HEALTHCHECK` на `/health/live`) и `infra/docker/web.Dockerfile` (сборка Vite → `nginx:1.27-alpine` с `no-cache` для `index.html`/`sw.js` и `immutable` для `/assets/*`).
2. `infra/compose.prod.yml` поднимает 2 реплики API (`DISPATCH_IN_PROCESS=false`), выделенный `dispatch-worker`, `web`, `caddy` (`infra/Caddyfile` с `health_uri /health/ready`), `postgres`, `redis` и `prometheus` с политикой `restart: unless-stopped`.
3. В `.github/workflows/ci.yml` закреплён автоматический пайплайн проверки (`lint`, `typecheck`, unit-тесты пакетов, `build`).

## Последствия

- Обновление кластера выполняется поэтапно через `/health/ready`, а WS-клиенты бесшовно переподключаются с досылкой по `seq`.
