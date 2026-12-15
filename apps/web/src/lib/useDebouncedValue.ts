import { useEffect, useState } from "react";

/**
 * Debounce значения: обновляет выход только после паузы delayMs в наборе текста.
 * Не путать с throttle: при непрерывном наборе 10 букв подряд запрос уйдёт один раз в конце паузы.
 */
export function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debounced, setDebounced] = useState<T>(value);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);

  return debounced;
}
