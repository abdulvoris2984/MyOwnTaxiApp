import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./src/test/setup-env.ts"],
    testTimeout: 15_000,
    // Интеграционные тесты ходят в настоящие PostgreSQL и Redis — запускаем файлы по очереди
    fileParallelism: false,
  },
});
