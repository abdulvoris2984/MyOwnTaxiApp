import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./src/test/setup-env.ts"],
    // До и после прогона — убрать тестовые сессии засевных пользователей (см. global-setup.ts)
    globalSetup: ["./src/test/global-setup.ts"],
    testTimeout: 15_000,
    // Интеграционные тесты ходят в настоящие PostgreSQL и Redis — запускаем файлы по очереди
    fileParallelism: false,
  },
});
