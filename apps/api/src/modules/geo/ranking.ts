import type { AutocompleteItem, LatLon, PlaceCategory, RecentPlace, SavedPlace } from "@taxi/contracts";
import { distanceMeters } from "@taxi/geo";
import type { ProviderCandidate } from "./providers/types";
import { computeHighlightRanges, normalizeSearchQuery } from "./text-normalize";

const DEDUP_DISTANCE_M = 15;
const PERSONAL_MATCH_DISTANCE_M = 25;

const CATEGORY_BONUS: Record<PlaceCategory, number> = {
  house: 1.0,
  poi: 0.9,
  street: 0.7,
  locality: 0.35,
};

const SAVED_KIND_TITLE: Record<SavedPlace["kind"], string> = {
  home: "Дом",
  work: "Работа",
  favorite: "Избранное",
};

/**
 * Дедупликация кандидатов провайдера (до записи в общий кэш Redis):
 * убираем повторы с тем же providerRef или с тем же названием в радиусе 15 м.
 */
export function deduplicateCandidates(candidates: readonly ProviderCandidate[]): ProviderCandidate[] {
  const result: ProviderCandidate[] = [];
  const seenRefs = new Set<string>();

  for (const candidate of candidates) {
    if (seenRefs.has(candidate.providerRef)) continue;
    const normTitle = normalizeSearchQuery(candidate.title);
    const duplicateNearby = result.some(
      (existing) =>
        normalizeSearchQuery(existing.title) === normTitle &&
        distanceMeters(existing.location, candidate.location) <= DEDUP_DISTANCE_M,
    );
    if (duplicateNearby) continue;

    seenRefs.add(candidate.providerRef);
    result.push({ ...candidate, providerRank: result.length });
  }
  return result;
}

function matchesAllTokens(haystackNorm: string, queryTokens: readonly string[]): boolean {
  if (queryTokens.length === 0) return false;
  return queryTokens.every((t) => haystackNorm.includes(t));
}

export type RerankParams = {
  candidates: readonly ProviderCandidate[];
  savedPlaces: readonly SavedPlace[];
  recentPlaces: readonly RecentPlace[];
  rawQuery: string;
  queryNorm: string;
  bias: LatLon;
  limit: number;
  isInsideServiceArea: (point: LatLon) => boolean;
};

/**
 * Постобработка и персональное переранжирование (выполняется ПОСЛЕ общего кэша Redis,
 * чтобы персональные адреса пользователя никогда не попадали в общий кэш):
 *   score = 0.45 · (1 / (1 + rank)) + 0.25 · exp(−d / 5 км) + 0.15 · бонусТипа + 0.45 · личныйБонус
 */
export function rerankAutocomplete(params: RerankParams): AutocompleteItem[] {
  const queryTokens = params.queryNorm.split(" ").filter(Boolean);
  const scored: { item: AutocompleteItem; score: number }[] = [];

  // 1. Сохранённые места пользователя («Дом», «Работа», «Избранное»), подходящие по тексту запроса
  for (const saved of params.savedPlaces) {
    const displayTitle = saved.kind === "favorite" ? saved.label?.trim() || saved.title : SAVED_KIND_TITLE[saved.kind];
    const searchable = normalizeSearchQuery(`${displayTitle} ${saved.title} ${saved.subtitle ?? ""}`);
    if (!matchesAllTokens(searchable, queryTokens)) continue;

    const distM = distanceMeters(params.bias, saved.location);
    const inArea = params.isInsideServiceArea(saved.location);
    const proximity = Math.exp(-distM / 5_000);
    const score = 0.45 * 1 + 0.25 * proximity + 0.15 * CATEGORY_BONUS.house + 0.45 * 1.0 + (inArea ? 0.08 : 0);

    scored.push({
      score,
      item: {
        id: `saved:${saved.id}`,
        providerRef: saved.placeId ? `place:${saved.placeId}` : `saved:${saved.id}`,
        title: displayTitle,
        subtitle: displayTitle === saved.title ? saved.subtitle : saved.title,
        category: "house",
        location: saved.location,
        distanceM: distM,
        inServiceArea: inArea,
        highlight: computeHighlightRanges(displayTitle, params.rawQuery),
        source: "saved",
      },
    });
  }

  // 2. Кандидаты от геокодера + персональный бонус, если точка совпадает с сохранённой или недавней
  for (const candidate of params.candidates) {
    const distM = distanceMeters(params.bias, candidate.location);
    const inArea = params.isInsideServiceArea(candidate.location);
    const providerPosScore = 1 / (1 + candidate.providerRank);
    const proximity = Math.exp(-distM / 5_000);
    const catBonus = CATEGORY_BONUS[candidate.category];

    let personalBonus = 0;
    const nearSaved = params.savedPlaces.some(
      (s) => distanceMeters(s.location, candidate.location) <= PERSONAL_MATCH_DISTANCE_M,
    );
    if (nearSaved) {
      personalBonus = 0.9;
    } else {
      const matchedRecent = params.recentPlaces.find(
        (r) =>
          r.placeKey === candidate.providerRef ||
          distanceMeters(r.location, candidate.location) <= PERSONAL_MATCH_DISTANCE_M,
      );
      if (matchedRecent) {
        personalBonus = Math.min(0.85, 0.45 + 0.1 * matchedRecent.useCount);
      }
    }

    const score =
      0.45 * providerPosScore + 0.25 * proximity + 0.15 * catBonus + 0.45 * personalBonus + (inArea ? 0.08 : 0);

    scored.push({
      score,
      item: {
        id: `${candidate.provider}:${candidate.providerRef}`,
        providerRef: candidate.providerRef,
        title: candidate.title,
        subtitle: candidate.subtitle,
        category: candidate.category,
        address: candidate.address,
        location: candidate.location,
        distanceM: distM,
        inServiceArea: inArea,
        highlight: computeHighlightRanges(candidate.title, params.rawQuery),
        source: "provider",
      },
    });
  }

  // 3. Недавние места, которых не оказалось в выдаче провайдера, но которые подходят под запрос
  for (const recent of params.recentPlaces) {
    const searchable = normalizeSearchQuery(`${recent.title} ${recent.subtitle ?? ""}`);
    if (!matchesAllTokens(searchable, queryTokens)) continue;

    const alreadyCovered = scored.some(
      (s) =>
        s.item.providerRef === recent.placeKey ||
        distanceMeters(s.item.location, recent.location) <= PERSONAL_MATCH_DISTANCE_M,
    );
    if (alreadyCovered) continue;

    const distM = distanceMeters(params.bias, recent.location);
    const inArea = params.isInsideServiceArea(recent.location);
    const proximity = Math.exp(-distM / 5_000);
    const personalBonus = Math.min(0.85, 0.45 + 0.1 * recent.useCount);
    const score =
      0.45 * 0.7 + 0.25 * proximity + 0.15 * CATEGORY_BONUS.house + 0.45 * personalBonus + (inArea ? 0.08 : 0);

    scored.push({
      score,
      item: {
        id: `recent:${recent.placeKey}`,
        providerRef: recent.placeKey,
        title: recent.title,
        subtitle: recent.subtitle,
        category: "house",
        location: recent.location,
        distanceM: distM,
        inServiceArea: inArea,
        highlight: computeHighlightRanges(recent.title, params.rawQuery),
        source: "recent",
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, params.limit).map((s) => s.item);
}
