import { useCallback, useState } from "react";

/** localStorage может быть недоступен (приватный режим, запрет cookies) — никогда не роняем из-за него приложение. */
export function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // не страшно: настройка просто не запомнится
  }
}

/**
 * Черновик формы в sessionStorage (живёт в этой вкладке до её закрытия): перезагрузка страницы
 * посреди мастера не стирает введённое. Пароли и коды сюда не кладём.
 */
export function useSessionDraft<T extends object>(
  key: string,
  initial: T,
): [T, (patch: Partial<T>) => void, () => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = window.sessionStorage.getItem(key);
      return raw ? { ...initial, ...(JSON.parse(raw) as Partial<T>) } : initial;
    } catch {
      return initial;
    }
  });
  const update = useCallback(
    (patch: Partial<T>) =>
      setValue((prev) => {
        const next = { ...prev, ...patch };
        try {
          window.sessionStorage.setItem(key, JSON.stringify(next));
        } catch {
          // без хранилища черновик просто не переживёт перезагрузку
        }
        return next;
      }),
    [key],
  );
  const clear = useCallback(() => {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // нечего чистить
    }
    setValue(initial);
  }, [key, initial]);
  return [value, update, clear];
}
