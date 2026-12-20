import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Локальное хранилище файлов (позже его можно заменить на MinIO / S3 с тем же интерфейсом).
 * Имя файла на диске — случайный ключ: исходное имя от клиента не используется никогда
 * (нет path traversal вроде «../../.env» и нет утечки ФИО в именах файлов).
 * Файлы отдаются только через эндпоинт с проверкой прав, а не как публичная статика.
 */
const KEY_RE = /^[0-9a-f]{2}\/[0-9a-f]{32}$/;

export class LocalFileStorage {
  constructor(private readonly rootDir: string) {}

  async put(content: Buffer): Promise<string> {
    const name = randomBytes(16).toString("hex");
    const key = `${name.slice(0, 2)}/${name}`;
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { flag: "wx" });
    return key;
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.pathFor(key));
  }

  private pathFor(key: string): string {
    if (!KEY_RE.test(key)) throw new Error("недопустимый ключ хранилища");
    return join(this.rootDir, "driver-documents", key);
  }
}
