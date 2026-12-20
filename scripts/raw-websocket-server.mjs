/**
 * Учебный сервер WebSocket (RFC 6455) на голом модуле node:http — без библиотек.
 * Показывает всю механику протокола:
 *   1. HTTP Upgrade + Sec-WebSocket-Accept = base64(SHA-1(key + MAGIC_GUID))
 *   2. Разбор битов фрейма (FIN, opcode, MASK, payload length 7 / 16 / 64 бит)
 *   3. Снятие XOR-маски клиентского фрейма и отправка немаскированного серверного фрейма
 *   4. Управляющие фреймы ping (0x9) → pong (0xA) и close (0x8)
 *
 * Запуск: npm run ws:raw
 * Проверка из консоли браузера:
 *   const ws = new WebSocket("ws://localhost:3999");
 *   ws.onmessage = (e) => console.log("ответ:", e.data);
 *   ws.onopen = () => ws.send("Салом из Ташкента!");
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function computeWebSocketAccept(secWebSocketKey) {
  return createHash("sha1")
    .update(secWebSocketKey + WS_MAGIC_GUID)
    .digest("base64");
}

export function decodeClientFrame(buf) {
  if (buf.length < 2) return null;
  const first = buf[0];
  const second = buf[1];
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let payloadLen = second & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buf.length < offset + 2) return null;
    payloadLen = buf.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLen === 127) {
    if (buf.length < offset + 8) return null;
    payloadLen = Number(buf.readBigUInt64BE(offset));
    offset += 8;
  }

  let maskKey = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
  }

  if (buf.length < offset + payloadLen) return null;
  const rawPayload = buf.subarray(offset, offset + payloadLen);
  const payload = Buffer.alloc(payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    payload[i] = maskKey ? rawPayload[i] ^ maskKey[i % 4] : rawPayload[i];
  }

  return { fin, opcode, masked, payload, bytesConsumed: offset + payloadLen };
}

export function encodeServerFrame(payloadBuf, opcode = 0x1) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

export function createRawWebSocketServer() {
  const upgradedSockets = new Set();
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Raw RFC 6455 WebSocket server. Подключитесь по ws://localhost:3999\n");
  });

  server.on("upgrade", (req, socket, head) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || req.headers.upgrade?.toLowerCase() !== "websocket") {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    upgradedSockets.add(socket);
    socket.on("close", () => upgradedSockets.delete(socket));

    const accept = computeWebSocketAccept(key);
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    let pending = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    const processPending = () => {
      while (pending.length > 0) {
        const frame = decodeClientFrame(pending);
        if (!frame) break;
        pending = pending.subarray(frame.bytesConsumed);

        if (frame.opcode === 0x8) {
          socket.write(encodeServerFrame(Buffer.from([0x03, 0xe8]), 0x8));
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeServerFrame(frame.payload, 0xa));
          continue;
        }
        if (frame.opcode === 0x1) {
          const text = frame.payload.toString("utf8");
          const reply = `echo[${frame.payload.length}B]: ${text}`;
          socket.write(encodeServerFrame(Buffer.from(reply, "utf8"), 0x1));
        }
      }
    };

    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      processPending();
    });
    if (pending.length > 0) processPending();
  });

  server.on("close", () => {
    for (const s of upgradedSockets) s.destroy();
    upgradedSockets.clear();
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.RAW_WS_PORT ?? 3999);
  const server = createRawWebSocketServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`Учебный RFC 6455 WebSocket-сервер слушает ws://127.0.0.1:${port}`);
  });
}
