export type TimeFactorRule = {
  id: string;
  /** Битовая маска дней: бит 0 (1) = Пн, бит 1 (2) = Вт, …, бит 6 (64) = Вс. */
  daysMask: number;
  /** Локальное время начала "HH:MM" или "HH:MM:SS" */
  startLocal: string;
  /** Локальное время конца "HH:MM" или "HH:MM:SS" (если меньше startLocal — интервал через полночь) */
  endLocal: string;
  etaFactor: number;
  priority: number;
  label: string | null;
};

export type ResolvedEtaFactor = {
  etaFactor: number;
  label: string | null;
  localTime: string;
  /** 0 = Понедельник … 6 = Воскресенье */
  localWeekday: number;
};

const WEEKDAY_INDEX: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

function parseTimeToSeconds(hms: string): number {
  const parts = hms.split(":").map(Number);
  const h = parts[0] ?? 0;
  const m = parts[1] ?? 0;
  const s = parts[2] ?? 0;
  return h * 3600 + m * 60 + s;
}

/**
 * Переводит UTC-момент `at` в локальный день недели и время часового пояса зоны обслуживания
 * (например, `Asia/Tashkent`) независимо от системного часового пояса сервера (`TZ=UTC`).
 */
export function extractLocalTimeInZone(
  at: Date,
  timezone: string,
): {
  weekday: number;
  secondsOfDay: number;
  hhmmss: string;
} {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const wdName = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const weekday = WEEKDAY_INDEX[wdName] ?? 0;

  const hh = get("hour");
  const mm = get("minute");
  const ss = get("second");
  const hhmmss = `${hh}:${mm}:${ss}`;
  return {
    weekday,
    secondsOfDay: parseTimeToSeconds(hhmmss),
    hhmmss,
  };
}

/**
 * Находит коэффициент ETA по локальному времени зоны с поддержкой интервалов через полночь (22:30–06:00).
 * Если подходит несколько правил — выбирает правило с максимальным priority (при равенстве — с большим etaFactor).
 */
export function resolveEtaFactor(rules: readonly TimeFactorRule[], at: Date, timezone: string): ResolvedEtaFactor {
  const local = extractLocalTimeInZone(at, timezone);
  const todayBit = 1 << local.weekday;
  const yesterdayBit = 1 << ((local.weekday + 6) % 7);

  let best: TimeFactorRule | null = null;

  for (const rule of rules) {
    const startSec = parseTimeToSeconds(rule.startLocal);
    const endSec = parseTimeToSeconds(rule.endLocal);

    let matches = false;
    if (startSec <= endSec) {
      matches = (rule.daysMask & todayBit) !== 0 && local.secondsOfDay >= startSec && local.secondsOfDay < endSec;
    } else {
      // Интервал через полночь (например, 22:30–06:00):
      // вечерняя половина относится к сегодняшнему дню маски, утренняя до 06:00 — к начавшейся вчера ночи
      const inEvening = (rule.daysMask & todayBit) !== 0 && local.secondsOfDay >= startSec;
      const inMorning = (rule.daysMask & yesterdayBit) !== 0 && local.secondsOfDay < endSec;
      matches = inEvening || inMorning;
    }

    if (!matches) continue;
    if (
      !best ||
      rule.priority > best.priority ||
      (rule.priority === best.priority && rule.etaFactor > best.etaFactor)
    ) {
      best = rule;
    }
  }

  return {
    etaFactor: best ? best.etaFactor : 1.0,
    label: best ? best.label : null,
    localTime: local.hhmmss,
    localWeekday: local.weekday,
  };
}
