import { describe, expect, it } from "vitest";
import type { ProviderCandidate } from "./providers/types";
import { deduplicateCandidates, rerankAutocomplete } from "./ranking";
import { normalizeSearchQuery } from "./text-normalize";

const BIAS = { lat: 41.3111, lon: 69.2797 };

function makeCandidate(overrides: Partial<ProviderCandidate>): ProviderCandidate {
  return {
    provider: "photon",
    providerRef: "osm:W:1",
    title: "Проспект Амира Темура, 10",
    subtitle: "Ташкент",
    category: "house",
    precision: "house",
    address: {},
    location: { lat: 41.312, lon: 69.28 },
    bbox: null,
    providerRank: 0,
    ...overrides,
  };
}

describe("deduplicateCandidates и rerankAutocomplete", () => {
  it("схлопывает дубликаты по providerRef и одинаковые названия в пределах 15 м", () => {
    const list = deduplicateCandidates([
      makeCandidate({ providerRef: "osm:W:1", title: "Амира Темура, 10", location: { lat: 41.312, lon: 69.28 } }),
      makeCandidate({ providerRef: "osm:W:1", title: "Амира Темура, 10" }),
      makeCandidate({
        providerRef: "osm:N:2",
        title: "амира темура 10",
        location: { lat: 41.31205, lon: 69.28002 }, // ~6 м от первого
      }),
      makeCandidate({
        providerRef: "osm:W:3",
        title: "Амира Темура, 10",
        location: { lat: 41.35, lon: 69.3 }, // далеко — другой объект, оставляем
      }),
    ]);

    expect(list.map((c) => c.providerRef)).toEqual(["osm:W:1", "osm:W:3"]);
  });

  it("поднимает близкий дом и сохранённое место выше далёкой одноимённой улицы вне зоны", () => {
    const candidates: ProviderCandidate[] = [
      makeCandidate({
        providerRef: "osm:W:far",
        title: "Улица Навои",
        subtitle: "Самарканд",
        category: "street",
        location: { lat: 39.6542, lon: 66.9597 },
        providerRank: 0,
      }),
      makeCandidate({
        providerRef: "osm:W:near",
        title: "Улица Навои, 12",
        subtitle: "Ташкент",
        category: "house",
        location: { lat: 41.319, lon: 69.268 },
        providerRank: 1,
      }),
    ];

    const ranked = rerankAutocomplete({
      candidates,
      savedPlaces: [
        {
          id: "019ac000-0000-7000-8000-000000000901",
          kind: "work",
          label: null,
          placeId: null,
          title: "Улица Навои, 25",
          subtitle: "Ташкент",
          location: { lat: 41.32, lon: 69.265 },
          entrance: "2",
          driverComment: null,
          createdAt: "2026-12-15T10:00:00.000Z",
          updatedAt: "2026-12-15T10:00:00.000Z",
        },
      ],
      recentPlaces: [],
      rawQuery: "Навои",
      queryNorm: normalizeSearchQuery("Навои"),
      bias: BIAS,
      limit: 8,
      isInsideServiceArea: (p) => p.lat > 41.15 && p.lat < 41.45,
    });

    expect(ranked[0]?.source).toBe("saved");
    expect(ranked[0]?.title).toBe("Работа");
    expect(ranked[1]?.providerRef).toBe("osm:W:near");
    expect(ranked[1]?.inServiceArea).toBe(true);
    expect(ranked[2]?.providerRef).toBe("osm:W:far");
    expect(ranked[2]?.inServiceArea).toBe(false);
  });
});
