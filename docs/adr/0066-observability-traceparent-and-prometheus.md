# ADR 0066: Наблюдаемость — W3C Trace Context (`traceparent`), RED-метрики Prometheus и контроль кардинальности

**Статус:** Принято (Фаза 14)

## Контекст

Для диагностики сбоев и регрессий производительности в распределённом кластере недостаточно одних текстовых логов: нужны агрегированные метрики и сквозной идентификатор трассы между браузером, API, outbox и WebSocket.

## Решение

1. В `apps/api/src/platform/request-context.ts` реализован парсинг и генерация W3C `traceparent` (`00-<32hex>-<16hex>-<flags>`): входящий `traceId` сохраняется, прокидывается в заголовках ответа `x-trace-id` / `traceparent` и автоматически добавляется в каждый дочерний лог Pino.
2. В `apps/api/src/platform/metrics/registry.ts` реализован лёгкий реестр метрик в формате Prometheus text v0.0.4 (`GET /metrics`): `http_requests_total`, `http_request_duration_seconds`, системные gauge процесса и `taxi_invariants_ok`.
3. Меткой маршрута выступает строго шаблон Fastify `request.routeOptions.url` (а не сырой URL с UUID), плюс жёсткий потолок на число уникальных временных рядов (защита от взрыва кардинальности).
4. В `infra/observability/` описаны как код `prometheus.yml`, SLO-алерты `alerts.yml` (burn rate 5xx, p99 latency, `taxi_invariants_ok == 0`) и дашборд `grafana-dashboard.json`.

## Последствия

- Любой запрос связывает логи, трассу и метрики без внешних платных агентов.
