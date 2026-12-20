/**
 * Проверка заголовка Origin при WebSocket-рукопожатии — защита от CSWSH
 * (Cross-Site WebSocket Hijacking: браузер не применяет CORS к WebSocket).
 * Поддерживает точные совпадения и wildcard поддоменов вида `http://*.localhost:5173`.
 */
export function isOriginAllowed(origin: string | undefined, allowedPatterns: readonly string[]): boolean {
  if (!origin) return true; // не-браузерные клиенты / серверные тесты без Origin
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  for (const pattern of allowedPatterns) {
    if (pattern === origin) return true;
    const starIdx = pattern.indexOf("://*.");
    if (starIdx !== -1) {
      const expectedProto = `${pattern.slice(0, starIdx)}:`;
      const rest = pattern.slice(starIdx + 5); // например "localhost:5173"
      const [expectedHost, expectedPort = ""] = rest.split(":");
      const actualPort = parsed.port;
      const hostMatches =
        parsed.hostname === expectedHost || (expectedHost ? parsed.hostname.endsWith(`.${expectedHost}`) : false);
      if (parsed.protocol === expectedProto && hostMatches && actualPort === expectedPort) {
        return true;
      }
    }
  }
  return false;
}
