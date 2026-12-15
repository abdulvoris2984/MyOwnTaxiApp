import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Тесты берут настройки подключения из корневого .env, но работают в режиме test и без логов
const rootEnv = resolve(import.meta.dirname, "../../../../.env");
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

process.env.APP_ENV = "test";
process.env.LOG_LEVEL = "silent";
process.env.INSTANCE_ID = "api-test";
