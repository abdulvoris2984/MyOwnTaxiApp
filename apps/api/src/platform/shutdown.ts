import type { Logger } from "pino";

type Hook = { name: string; fn: (reason: string) => Promise<void> | void };

/**
 * Graceful shutdown — корректная остановка вместо мгновенного обрыва.
 * Обработчики выполняются в порядке, ОБРАТНОМ регистрации: последним открыли — первым закрываем
 * (сначала перестаём принимать запросы, в самом конце закрываем базу).
 */
export class ShutdownManager {
  private readonly hooks: Hook[] = [];
  private shuttingDown = false;

  constructor(
    private readonly log: Logger,
    private readonly exit: (code: number) => void = (code) => process.exit(code),
    private readonly timeoutMs = 10_000,
  ) {}

  register(name: string, fn: Hook["fn"]): void {
    this.hooks.push({ name, fn });
  }

  /** true с первой миллисекунды остановки — readiness сразу начинает отвечать 503. */
  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  async shutdown(reason: string, exitCode = 0): Promise<void> {
    if (this.shuttingDown) {
      this.log.warn({ reason }, "повторный сигнал во время остановки — немедленный выход");
      this.exit(1);
      return;
    }
    this.shuttingDown = true;
    this.log.info({ reason }, "остановка: начало");

    const guard = setTimeout(() => {
      this.log.error({ timeoutMs: this.timeoutMs }, "остановка не уложилась в таймаут — принудительный выход");
      this.exit(1);
    }, this.timeoutMs);
    guard.unref();

    for (const hook of [...this.hooks].reverse()) {
      try {
        this.log.info({ step: hook.name }, "остановка: шаг");
        await hook.fn(reason);
      } catch (err) {
        this.log.error({ step: hook.name, err }, "остановка: шаг завершился ошибкой");
      }
    }

    clearTimeout(guard);
    this.log.info("остановка: завершено");
    this.exit(exitCode);
  }
}
