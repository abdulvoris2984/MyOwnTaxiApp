import type { Server } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { isOriginAllowed } from "./origin-check";
import { SocketRateLimiter } from "./rate-limiter";

type RawWsModule = {
  computeWebSocketAccept: (key: string) => string;
  decodeClientFrame: (
    buf: Buffer,
  ) => { fin: boolean; opcode: number; masked: boolean; payload: Buffer; bytesConsumed: number } | null;
  encodeServerFrame: (payloadBuf: Buffer, opcode?: number) => Buffer;
  createRawWebSocketServer: () => Server;
};

async function loadRawWs(): Promise<RawWsModule> {
  const url = pathToFileURL(resolve(import.meta.dirname, "../../../../../scripts/raw-websocket-server.mjs")).href;
  return (await import(url)) as RawWsModule;
}

describe("Учебный RFC 6455 WebSocket-кодек (Фаза 5)", () => {
  it("вычисляет Sec-WebSocket-Accept точно по эталонному вектору RFC 6455 §1.3", async () => {
    const { computeWebSocketAccept } = await loadRawWs();
    expect(computeWebSocketAccept("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });

  it("снимает XOR-маску с клиентского текстового фрейма и кодирует серверный ответ", async () => {
    const { decodeClientFrame, encodeServerFrame } = await loadRawWs();
    const text = "Салом, Ташкент!";
    const payload = Buffer.from(text, "utf8");
    const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
    const maskedPayload = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) {
      maskedPayload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
    }
    const clientFrame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, maskedPayload]);

    const decoded = decodeClientFrame(clientFrame);
    expect(decoded).not.toBeNull();
    expect(decoded?.fin).toBe(true);
    expect(decoded?.opcode).toBe(0x1);
    expect(decoded?.masked).toBe(true);
    expect(decoded?.payload.toString("utf8")).toBe(text);

    const serverFrame = encodeServerFrame(payload, 0x1);
    expect(serverFrame[0]).toBe(0x81);
    expect(serverFrame[1]).toBe(payload.length);
    expect(serverFrame.subarray(2).toString("utf8")).toBe(text);
  });

  it("выполняет реальное HTTP 101 рукопожатие и эхо с настоящим WebSocket-клиентом (RFC 6455)", async () => {
    const { createRawWebSocketServer } = await loadRawWs();
    const server = createRawWebSocketServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");

    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
        ws.addEventListener("open", () => ws.send("hello"));
        ws.addEventListener("message", (ev) => {
          const text = String(ev.data);
          ws.close(1000);
          resolve(text);
        });
        ws.addEventListener("error", (err) => reject(err));
      });

      expect(reply).toBe("echo[5B]: hello");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("CSWSH Origin check и per-socket rate limiter", () => {
  it("пропускает разрешённые поддомены *.localhost и блокирует чужой Origin", () => {
    const allowed = ["http://localhost:5173", "http://*.localhost:5173"];
    expect(isOriginAllowed("http://localhost:5173", allowed)).toBe(true);
    expect(isOriginAllowed("http://passenger.localhost:5173", allowed)).toBe(true);
    expect(isOriginAllowed("http://driver2.localhost:5173", allowed)).toBe(true);
    expect(isOriginAllowed("http://127.0.0.1:8000", allowed)).toBe(false);
    expect(isOriginAllowed("http://evil-localhost.com:5173", allowed)).toBe(false);
    expect(isOriginAllowed("https://passenger.localhost:5173", allowed)).toBe(false);
  });

  it("SocketRateLimiter: допускает всплеск до 40 событий и отключает после 5 нарушений", () => {
    const limiter = new SocketRateLimiter(40, 20, 5, 1_000);
    for (let i = 0; i < 40; i++) {
      expect(limiter.consume(1_000).allowed).toBe(true);
    }
    for (let v = 1; v <= 4; v++) {
      const r = limiter.consume(1_000);
      expect(r.allowed).toBe(false);
      expect(r.disconnect).toBe(false);
    }
    const fifth = limiter.consume(1_000);
    expect(fifth.allowed).toBe(false);
    expect(fifth.disconnect).toBe(true);
  });
});
