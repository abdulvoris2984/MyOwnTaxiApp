import type { SmsInboxItem } from "@taxi/contracts";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Clock } from "../../platform/clock";
import { newId } from "../../platform/ids";
import { maskPhone } from "./phone";

export type SmsMessage = { to: string; text: string; purpose: "login" };

/**
 * Адаптер отправки SMS (паттерн «порт и адаптер»): сервис входа знает только этот интерфейс.
 * Настоящий провайдер (Eskiz, Play Mobile, Twilio…) потом просто реализует тот же метод.
 */
export interface SmsSender {
  send(message: SmsMessage): Promise<{ providerMessageId: string }>;
}

export const DEV_SMS_INBOX_KEY = "dev:sms:inbox";
const INBOX_SIZE = 50;
const INBOX_TTL_S = 86_400;

/**
 * Dev-реализация: «SMS» попадает в Redis-список dev:sms:inbox (последние 50, сутки).
 * Получатель хранится только в маскированном виде — найти свой код помогают последние 4 цифры.
 * Текст SMS (в нём код) в лог не пишем ни на каком уровне: секреты не должны попадать в логи — для этого есть «входящие».
 */
export class DevInboxSmsSender implements SmsSender {
  constructor(private readonly deps: { redis: Redis; log: Logger; clock: Clock }) {}

  async send(message: SmsMessage): Promise<{ providerMessageId: string }> {
    const item: SmsInboxItem = {
      id: newId(),
      toMasked: maskPhone(message.to) ?? "***",
      text: message.text,
      purpose: message.purpose,
      createdAt: this.deps.clock.now().toISOString(),
    };
    await this.deps.redis
      .multi()
      .lpush(DEV_SMS_INBOX_KEY, JSON.stringify(item))
      .ltrim(DEV_SMS_INBOX_KEY, 0, INBOX_SIZE - 1)
      .expire(DEV_SMS_INBOX_KEY, INBOX_TTL_S)
      .exec();
    this.deps.log.debug({ to: item.toMasked, messageId: item.id }, "dev-SMS отправлена во «входящие»");
    return { providerMessageId: item.id };
  }
}

export async function readDevInbox(redis: Redis): Promise<SmsInboxItem[]> {
  const raw = await redis.lrange(DEV_SMS_INBOX_KEY, 0, INBOX_SIZE - 1);
  return raw.flatMap((s) => {
    try {
      return [JSON.parse(s) as SmsInboxItem];
    } catch {
      return [];
    }
  });
}

/** Тестовая реализация: складывает сообщения в массив, чтобы тест «прочитал» код из SMS. */
export class MemorySmsSender implements SmsSender {
  readonly sent: SmsMessage[] = [];
  async send(message: SmsMessage): Promise<{ providerMessageId: string }> {
    this.sent.push(message);
    return { providerMessageId: newId() };
  }
  lastCodeFor(phoneE164: string): string | null {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      const m = this.sent[i];
      if (m?.to === phoneE164) return /\b(\d{6})\b/.exec(m.text)?.[1] ?? null;
    }
    return null;
  }
}
