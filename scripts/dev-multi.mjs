/**
 * Запуск кластера из двух инстансов API (api-1 :3001, api-2 :3002) и Vite через nginx-балансировщик (:3080).
 * Кроссплатформенная замена env-переменных в cmd/PowerShell/bash.
 * Перед запуском подними инфраструктуру: npm run infra:up (поднимет и контейнер lb на :3080).
 */
import { spawn } from "node:child_process";

const isWin = process.platform === "win32";
const npmCmd = isWin ? "npm.cmd" : "npm";

const specs = [
  {
    name: "api-1",
    color: "\x1b[34m",
    args: ["run", "dev", "-w", "@taxi/api"],
    env: { INSTANCE_ID: "api-1", HTTP_HOST: "0.0.0.0", HTTP_PORT: "3001" },
  },
  {
    name: "api-2",
    color: "\x1b[36m",
    args: ["run", "dev", "-w", "@taxi/api"],
    env: { INSTANCE_ID: "api-2", HTTP_HOST: "0.0.0.0", HTTP_PORT: "3002" },
  },
  {
    name: "web",
    color: "\x1b[35m",
    args: ["run", "dev", "-w", "@taxi/web"],
    env: { VITE_API_PROXY_TARGET: "http://127.0.0.1:3080" },
  },
];

const reset = "\x1b[0m";
const children = [];

for (const spec of specs) {
  const child = spawn(npmCmd, spec.args, {
    env: { ...process.env, ...spec.env },
    stdio: ["ignore", "pipe", "pipe"],
    shell: isWin,
  });
  children.push(child);

  const prefix = `${spec.color}[${spec.name}]${reset} `;
  child.stdout?.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) {
      if (line) process.stdout.write(`${prefix}${line}\n`);
    }
  });
  child.stderr?.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) {
      if (line) process.stderr.write(`${prefix}${line}\n`);
    }
  });
  child.on("exit", (code) => {
    process.stdout.write(`${prefix}завершился с кодом ${code ?? 0}\n`);
  });
}

function stopAll() {
  for (const child of children) {
    try {
      child.kill("SIGINT");
    } catch {
      // уже остановлен
    }
  }
}

process.on("SIGINT", stopAll);
process.on("SIGTERM", stopAll);
