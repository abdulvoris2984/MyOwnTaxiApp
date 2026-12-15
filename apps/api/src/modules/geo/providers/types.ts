import type {
  GeocodingLang,
  GeocodingProviderName,
  LatLon,
  PlaceAddress,
  PlaceCategory,
  PlacePrecision,
} from "@taxi/contracts";

/**
 * Единая внутренняя модель кандидата после антикоррупционного слоя (Adapter).
 * Все странности конкретных геокодеров (строковые координаты Nominatim, перевёрнутый extent у Photon)
 * остаются внутри адаптеров и сюда никогда не протекают.
 */
export type ProviderCandidate = {
  provider: GeocodingProviderName;
  /** Стабильная ссылка на объект провайдера, например `osm:W:32491447`. */
  providerRef: string;
  title: string;
  subtitle: string | null;
  category: PlaceCategory;
  precision: PlacePrecision;
  address: PlaceAddress;
  location: LatLon;
  /** Канонический прямоугольник [minLon, minLat, maxLon, maxLat], если объект протяжённый. */
  bbox: [number, number, number, number] | null;
  /** Позиция кандидата в выдаче самого провайдера (0 — первый). */
  providerRank: number;
};

export type AutocompleteProviderParams = {
  query: string;
  bias: LatLon;
  limit: number;
  lang: GeocodingLang;
  timeoutMs: number;
  signal?: AbortSignal;
};

export type ReverseProviderParams = {
  point: LatLon;
  lang: GeocodingLang;
  timeoutMs: number;
  signal?: AbortSignal;
};

export interface GeocodingProvider {
  readonly name: GeocodingProviderName;
  readonly enabled: boolean;
  readonly baseUrl: string | null;
  autocomplete(params: AutocompleteProviderParams): Promise<ProviderCandidate[]>;
  reverse(params: ReverseProviderParams): Promise<ProviderCandidate | null>;
  lookup?(providerRef: string, opts: { lang: GeocodingLang; timeoutMs: number }): Promise<ProviderCandidate | null>;
  fetchRawAutocomplete(params: AutocompleteProviderParams): Promise<unknown>;
}

/** Округление координат до 6 знаков после запятой (≈ 0,11 м, соглашение §2.4). */
export function roundCoord(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

export function roundLatLon(p: LatLon): LatLon {
  return { lat: roundCoord(p.lat), lon: roundCoord(p.lon) };
}

export function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([timeoutSignal, external]) : timeoutSignal;
}
