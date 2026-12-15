import { describe, expect, it } from "vitest";
import {
  AutocompleteQuery,
  ErrorEnvelope,
  FeatureFlagKey,
  HealthReady,
  LatLon,
  MetaResponse,
  SavedPlaceCreate,
  SearchFeedbackBody,
} from "./index";

describe("LatLon", () => {
  it("принимает нормальную точку", () => {
    expect(LatLon.safeParse({ lat: 41.3111, lon: 69.2797 }).success).toBe(true);
  });

  it.each<[unknown, string]>([
    [{ lat: 91, lon: 37 }, "широта больше 90"],
    [{ lat: -90.1, lon: 37 }, "широта меньше -90"],
    [{ lat: 55, lon: 181 }, "долгота больше 180"],
    [{ lat: "55", lon: 37 }, "строка вместо числа"],
    [{ lon: 37 }, "нет широты"],
  ])("отклоняет %j (%s)", (value, _why) => {
    expect(LatLon.safeParse(value).success).toBe(false);
  });

  it("ловит самый частый гео-баг — перепутанные lat/lon (37, 155 → широта 155 невозможна)", () => {
    expect(LatLon.safeParse({ lat: 155.7, lon: 37.6 }).success).toBe(false);
  });
});

describe("ErrorEnvelope", () => {
  it("принимает корректную ошибку", () => {
    const ok = ErrorEnvelope.safeParse({
      error: { code: "NOT_FOUND", message: "Нет такого" },
      requestId: "abc",
    });
    expect(ok.success).toBe(true);
  });

  it("отклоняет пустой код и пустой requestId", () => {
    expect(ErrorEnvelope.safeParse({ error: { code: "", message: "x" }, requestId: "a" }).success).toBe(false);
    expect(ErrorEnvelope.safeParse({ error: { code: "X", message: "x" }, requestId: "" }).success).toBe(false);
  });
});

describe("HealthReady и MetaResponse", () => {
  it("принимает ответ «не готов» с упавшим Redis", () => {
    const r = HealthReady.safeParse({
      status: "not_ready",
      checks: {
        postgres: { ok: true, latencyMs: 2, postgis: "3.5.2" },
        redis: { ok: false, latencyMs: null, error: "timeout" },
      },
    });
    expect(r.success).toBe(true);
  });

  it("требует время сервера в ISO 8601", () => {
    const base = { apiVersion: "v1", build: { version: "0.1.0", gitSha: null }, instanceId: "api-1" };
    expect(MetaResponse.safeParse({ ...base, serverTime: "2026-11-26T10:00:00.000Z" }).success).toBe(true);
    expect(MetaResponse.safeParse({ ...base, serverTime: "вчера" }).success).toBe(false);
  });
});

describe("FeatureFlagKey", () => {
  it.each(["dispatch.algorithm", "tiles.mode", "surge_v2"])("принимает %s", (key) => {
    expect(FeatureFlagKey.safeParse(key).success).toBe(true);
  });
  it.each(["Dispatch", "a b", "x-y", ""])("отклоняет %j", (key) => {
    expect(FeatureFlagKey.safeParse(key).success).toBe(false);
  });
});

describe("Контракты геокодинга и мест (Фаза 2)", () => {
  it("AutocompleteQuery: отсекает 1 символ и строки длиннее 200 символов", () => {
    expect(AutocompleteQuery.safeParse({ q: "а" }).success).toBe(false);
    expect(AutocompleteQuery.safeParse({ q: "   а   " }).success).toBe(false);
    expect(AutocompleteQuery.safeParse({ q: "а".repeat(201) }).success).toBe(false);
    const ok = AutocompleteQuery.safeParse({ q: "  Амира Темура 4 ", lat: "41.3111", lon: "69.2797" });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.q).toBe("Амира Темура 4");
      expect(ok.data.limit).toBe(8);
      expect(ok.data.lang).toBe("ru");
    }
  });

  it("SavedPlaceCreate: ограничивает длину комментария водителю 300 символами", () => {
    const base = { kind: "home", title: "Амира Темура, 15", location: { lat: 41.3111, lon: 69.2797 } };
    expect(SavedPlaceCreate.safeParse({ ...base, driverComment: "Шлагбаум со двора" }).success).toBe(true);
    expect(SavedPlaceCreate.safeParse({ ...base, driverComment: "x".repeat(301) }).success).toBe(false);
  });

  it("SearchFeedbackBody: selectedRank может быть null («ушёл без выбора»), но не 0", () => {
    const base = {
      sessionId: "019ac000-0000-7000-8000-000000000099",
      queryNorm: "амира темура",
      provider: "photon",
      resultCount: 5,
      latencyMs: 25,
    };
    expect(SearchFeedbackBody.safeParse({ ...base, selectedRank: null }).success).toBe(true);
    expect(SearchFeedbackBody.safeParse({ ...base, selectedRank: 1 }).success).toBe(true);
    expect(SearchFeedbackBody.safeParse({ ...base, selectedRank: 0 }).success).toBe(false);
  });
});
