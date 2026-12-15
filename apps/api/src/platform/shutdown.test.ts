import { describe, expect, it } from "vitest";
import { createLogger } from "./logger";
import { ShutdownManager } from "./shutdown";

const log = createLogger({ appEnv: "test", logLevel: "silent", instanceId: "t" });

describe("ShutdownManager", () => {
  it("выполняет шаги в обратном порядке регистрации и выходит с кодом 0", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const manager = new ShutdownManager(log, (code) => exits.push(code));

    manager.register("postgres", () => void calls.push("postgres"));
    manager.register("boot-log", (reason) => void calls.push(`boot-log:${reason}`));
    manager.register("http", async () => void calls.push("http"));

    expect(manager.isShuttingDown).toBe(false);
    await manager.shutdown("SIGINT");

    expect(manager.isShuttingDown).toBe(true);
    expect(calls).toEqual(["http", "boot-log:SIGINT", "postgres"]);
    expect(exits).toEqual([0]);
  });

  it("ошибка одного шага не мешает остальным", async () => {
    const calls: string[] = [];
    const manager = new ShutdownManager(log, () => {});
    manager.register("a", () => void calls.push("a"));
    manager.register("broken", () => {
      throw new Error("boom");
    });
    await manager.shutdown("SIGTERM");
    expect(calls).toEqual(["a"]);
  });

  it("повторный сигнал во время остановки — немедленный выход с кодом 1", async () => {
    const exits: number[] = [];
    let release: () => void = () => {};
    const manager = new ShutdownManager(log, (code) => exits.push(code));
    manager.register("slow", () => new Promise<void>((resolve) => (release = resolve)));

    const first = manager.shutdown("SIGINT");
    await manager.shutdown("SIGINT");
    expect(exits).toEqual([1]);

    release();
    await first;
    expect(exits).toEqual([1, 0]);
  });
});
