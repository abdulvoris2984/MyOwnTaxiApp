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
