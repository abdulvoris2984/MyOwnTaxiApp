# ADR 0027. Важные события: сквозной seq, Redis Streams и снимок (snapshot + delta)

- **Статус:** принято · 2026-12-20

## Контекст

Обычный `emit` Socket.IO даёт гарантию at-most-once: при обрыве Wi-Fi, сне ноутбука или падении инстанса API события в полёте теряются.

## Решение

1. Делим события на **эфемерные** (at-most-once, `volatile`, без номеров — координаты, `presence.changed`, `system.hello`) и **важные** (`notification.created`, `system.notice`, позже статусы заказов и офферы).
2. Каждое важное событие упаковывается в единый конверт `RealtimeEnvelope` (`v: 1, type, id, stream, seq, ts, traceId, data`).
3. Публикация выполняется **атомарно одним Lua-скриптом** в Redis: `INCR rt:seq:{ns}:{userId}` → `XADD rt:stream:{ns}:{userId} MAXLEN ~ 200 <seq>-0 env <json>` → `EXPIRE` обоих ключей. Только после этого делается `emit` в комнату `user:{userId}`.
4. При переподключении клиент передаёт `lastSeq` (хранится в памяти и `sessionStorage`):
   - сервер читает `XRANGE rt:stream:{ns}:{userId} (<lastSeq>-0 +` и досылает пропущенное по порядку (`system.hello.resumed = true`);
   - если поток обрезан или истёк (`oldestSeq > lastSeq + 1`), сервер шлёт `system.resync.required`, а клиент запрашивает `GET /api/v1/me/realtime/snapshot?ns=…`.
5. **Правило снимка:** сервер **сначала** читает текущий `seq`, и **только потом** читает данные из PostgreSQL — так клиент безопасно применяет все дельты с `seq > snapshotSeq` без риска пропустить изменение.
6. На клиенте дубли отбрасываются по `seq <= lastAppliedSeq` и LRU-буферу последних 500 `id`; обнаружение дыры (`seq > lastAppliedSeq + 1`) автоматически инициирует resync.

## Последствия

- Даже полная очистка Redis (`FLUSHDB`) не теряет бизнес-состояние: клиент получает `resync` и восстанавливает истину из PostgreSQL (ADR 0002).
