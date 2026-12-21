/**
 * Выделенный процесс диспетчеризации (Фаза 12, §12.1-J):
 * - запускается отдельно от HTTP API (когда API стартует с `DISPATCH_IN_PROCESS=false`);
 * - поднимает цикл батч-матчинга (под арендой лидерства зоны), BullMQ воркеры и сверщик;
 * - выставляет минимальный HTTP `/health` (порт `DISPATCH_WORKER_PORT`, по умолчанию 3090);
 * - корректно закрывает BullMQ/DB/Redis по SIGINT/SIGTERM.
 */
import { createServer } from "node:http";
import { startStandaloneDispatchWorker } from "@taxi/api/dispatch-worker";

const PORT = Number(process.env.DISPATCH_WORKER_PORT ?? 3090);

async function main() {
  const handle = await startStandaloneDispatchWorker();
  const healthServer = createServer((req, res) => {
    if (req.url === "/health" || req.url === "/health/live") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", role: "dispatch-worker", uptimeS: Math.floor(process.uptime()) }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  healthServer.listen(PORT, "127.0.0.1", () => {
    console.log(`[dispatch-worker] запущен; health на http://127.0.0.1:${PORT}/health`);
  });

  const stop = async (signal: string) => {
    console.log(`[dispatch-worker] получен ${signal}, останавливаюсь…`);
    healthServer.close();
    await handle.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

main().catch((err) => {
  console.error("[dispatch-worker] фатальная ошибка:", err);
  process.exit(1);
});
