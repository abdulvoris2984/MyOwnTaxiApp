# ADR 0050: Асинхронная финализация фактического пробега (OSRM /match)

- **Статус:** Принято (Фаза 9)
- **Контекст:** Для прозрачного расчёта финальной стоимости в Фазе 10 нужен фактический пробег по дорогам, а не только плановая оценка quote.

## Решение
1. Во время поездки конвейер GPS (`tracking.service.ts`) проставляет `order_id` в `tracking.location_points`.
2. После перехода в `completed` запускается асинхронная финализация (`TripService.finalizeTrip`), не задерживающая ответ водителю:
   - трек привязывается к дорогам через OSRM `/match`;
   - при разрывах (`segments.length > 1`) пробелы оцениваются по прямой (`gap_bridged_m`);
   - при низкой уверенности (`confidence < 0.3`) или недоступности OSRM используется fallback по сумме haversine отфильтрованных точек.
3. Результат (`actual_distance_m`, `actual_duration_s`, `matched_polyline6`, `match_confidence`, `finalize_status = 'done'`) сохраняется в `orders.orders`.
