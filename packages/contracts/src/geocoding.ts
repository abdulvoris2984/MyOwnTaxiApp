import { z } from "zod";
import { LatLon } from "./common";

export const GeocodingProviderName = z.enum(["photon", "nominatim"]);
export type GeocodingProviderName = z.infer<typeof GeocodingProviderName>;

export const PlaceProvider = z.enum(["photon", "nominatim", "manual"]);
export type PlaceProvider = z.infer<typeof PlaceProvider>;

export const PlaceCategory = z.enum(["house", "street", "poi", "locality"]);
export type PlaceCategory = z.infer<typeof PlaceCategory>;

export const PlacePrecision = z.enum(["house", "street", "area", "coordinates"]);
export type PlacePrecision = z.infer<typeof PlacePrecision>;

export const GeocodingLang = z.enum(["ru", "uz", "en", "default"]);
export type GeocodingLang = z.infer<typeof GeocodingLang>;

/** Полуинтервал [start, end) совпадения в title для безопасной текстовой подсветки без innerHTML. */
export const HighlightRange = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]);
export type HighlightRange = z.infer<typeof HighlightRange>;

export const PlaceAddress = z.object({
  houseNumber: z.string().optional(),
  street: z.string().optional(),
  district: z.string().optional(),
  locality: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postcode: z.string().optional(),
  country: z.string().optional(),
  countryCode: z.string().optional(),
});
export type PlaceAddress = z.infer<typeof PlaceAddress>;

/** GET /api/v1/geo/autocomplete */
export const AutocompleteQuery = z.object({
  q: z.string().trim().min(2).max(200),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lon: z.coerce.number().min(-180).max(180).optional(),
  limit: z.coerce.number().int().min(1).max(20).default(8),
  lang: GeocodingLang.default("ru"),
  session: z.uuid().optional(),
});
export type AutocompleteQuery = z.infer<typeof AutocompleteQuery>;

export const AutocompleteItem = z.object({
  id: z.string().min(1),
  providerRef: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().nullable(),
  category: PlaceCategory,
  address: PlaceAddress.optional(),
  location: LatLon,
  distanceM: z.number().int().nonnegative().nullable(),
  inServiceArea: z.boolean(),
  highlight: z.array(HighlightRange),
  source: z.enum(["provider", "saved", "recent"]),
});
export type AutocompleteItem = z.infer<typeof AutocompleteItem>;

export const AutocompleteResponse = z.object({
  items: z.array(AutocompleteItem),
  provider: z.enum(["photon", "nominatim", "cache"]),
  cached: z.boolean(),
  degraded: z.boolean(),
  tookMs: z.number().int().nonnegative(),
});
export type AutocompleteResponse = z.infer<typeof AutocompleteResponse>;

/** GET /api/v1/geo/reverse */
export const ReverseQuery = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
  lang: GeocodingLang.default("ru"),
});
export type ReverseQuery = z.infer<typeof ReverseQuery>;

export const ReverseItem = z.object({
  id: z.string().min(1),
  providerRef: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().nullable(),
  precision: PlacePrecision,
  category: PlaceCategory,
  address: PlaceAddress.optional(),
  location: LatLon,
  distanceM: z.number().int().nonnegative(),
  inServiceArea: z.boolean(),
});
export type ReverseItem = z.infer<typeof ReverseItem>;

export const ReverseResponse = z.object({
  item: ReverseItem.nullable(),
  provider: z.enum(["photon", "nominatim", "cache"]),
  cached: z.boolean(),
  degraded: z.boolean(),
  tookMs: z.number().int().nonnegative(),
});
export type ReverseResponse = z.infer<typeof ReverseResponse>;

/** POST /api/v1/geo/places/resolve — сохранение канонического места в geo.places при выборе. */
export const ResolvePlaceBody = z.object({
  id: z.string().min(1).max(160),
  title: z.string().trim().min(1).max(200).optional(),
  subtitle: z.string().trim().max(300).nullable().optional(),
  category: PlaceCategory.optional(),
  address: PlaceAddress.optional(),
  location: LatLon.optional(),
});
export type ResolvePlaceBody = z.infer<typeof ResolvePlaceBody>;

export const ResolvedPlace = z.object({
  placeId: z.uuid(),
  provider: PlaceProvider,
  providerRef: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().nullable(),
  category: PlaceCategory,
  address: PlaceAddress,
  location: LatLon,
  inServiceArea: z.boolean(),
});
export type ResolvedPlace = z.infer<typeof ResolvedPlace>;

/** POST /api/v1/geo/search-feedback */
export const SearchFeedbackBody = z.object({
  sessionId: z.uuid(),
  queryNorm: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1).max(32),
  resultCount: z.number().int().min(0).max(100),
  selectedRank: z.number().int().min(1).max(100).nullable(),
  latencyMs: z.number().int().min(0).max(60_000),
});
export type SearchFeedbackBody = z.infer<typeof SearchFeedbackBody>;

/** Сохранённые места: /api/v1/me/places/saved */
export const SavedPlaceKind = z.enum(["home", "work", "favorite"]);
export type SavedPlaceKind = z.infer<typeof SavedPlaceKind>;

export const SavedPlace = z.object({
  id: z.uuid(),
  kind: SavedPlaceKind,
  label: z.string().nullable(),
  placeId: z.uuid().nullable(),
  title: z.string().min(1),
  subtitle: z.string().nullable(),
  location: LatLon,
  entrance: z.string().nullable(),
  driverComment: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type SavedPlace = z.infer<typeof SavedPlace>;

export const SavedPlaceList = z.object({ items: z.array(SavedPlace) });
export type SavedPlaceList = z.infer<typeof SavedPlaceList>;

export const SavedPlaceCreate = z.object({
  kind: SavedPlaceKind,
  label: z.string().trim().min(1).max(80).nullable().optional(),
  placeId: z.uuid().nullable().optional(),
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().trim().max(300).nullable().optional(),
  location: LatLon,
  entrance: z.string().trim().max(40).nullable().optional(),
  driverComment: z.string().trim().max(300).nullable().optional(),
});
export type SavedPlaceCreate = z.infer<typeof SavedPlaceCreate>;

export const SavedPlaceUpdate = z.object({
  label: z.string().trim().min(1).max(80).nullable().optional(),
  placeId: z.uuid().nullable().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  subtitle: z.string().trim().max(300).nullable().optional(),
  location: LatLon.optional(),
  entrance: z.string().trim().max(40).nullable().optional(),
  driverComment: z.string().trim().max(300).nullable().optional(),
});
export type SavedPlaceUpdate = z.infer<typeof SavedPlaceUpdate>;

export const SavedPlaceParams = z.object({ id: z.uuid() });

/** Недавние места: /api/v1/me/places/recent */
export const PlaceRole = z.enum(["pickup", "dropoff"]);
export type PlaceRole = z.infer<typeof PlaceRole>;

export const RecentPlace = z.object({
  placeKey: z.string().min(1),
  role: PlaceRole,
  title: z.string().min(1),
  subtitle: z.string().nullable(),
  location: LatLon,
  useCount: z.number().int().positive(),
  lastUsedAt: z.iso.datetime(),
});
export type RecentPlace = z.infer<typeof RecentPlace>;

export const RecentPlaceList = z.object({ items: z.array(RecentPlace) });
export type RecentPlaceList = z.infer<typeof RecentPlaceList>;

export const RecentPlacesQuery = z.object({
  role: PlaceRole.default("dropoff"),
  limit: z.coerce.number().int().min(1).max(20).default(10),
});
export type RecentPlacesQuery = z.infer<typeof RecentPlacesQuery>;

export const RecentPlaceUpsert = z.object({
  role: PlaceRole,
  placeKey: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().trim().max(300).nullable().optional(),
  location: LatLon,
});
export type RecentPlaceUpsert = z.infer<typeof RecentPlaceUpsert>;

/** Dev-ручки геокодера: /api/v1/dev/geo/* */
export const CircuitState = z.enum(["closed", "open", "half-open"]);
export type CircuitState = z.infer<typeof CircuitState>;

export const ProviderStatus = z.object({
  enabled: z.boolean(),
  baseUrl: z.string().nullable(),
  state: CircuitState,
  failures: z.number().int().nonnegative(),
  p50Ms: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  openedUntil: z.iso.datetime().nullable(),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;

export const DevGeoProvidersResponse = z.object({
  activePrimary: GeocodingProviderName,
  photon: ProviderStatus,
  nominatim: ProviderStatus,
  searchQuality: z.object({
    totalSessions: z.number().int().nonnegative(),
    abandonedRate: z.number().min(0).max(1),
    mrr: z.number().min(0).max(1).nullable(),
  }),
});
export type DevGeoProvidersResponse = z.infer<typeof DevGeoProvidersResponse>;

export const DevProviderParams = z.object({ name: GeocodingProviderName });

export const DevForceOpenBody = z.object({
  durationMs: z.number().int().min(1_000).max(300_000).default(15_000),
});
export type DevForceOpenBody = z.infer<typeof DevForceOpenBody>;

export const DevCacheFlushResponse = z.object({
  deletedKeys: z.number().int().nonnegative(),
});
export type DevCacheFlushResponse = z.infer<typeof DevCacheFlushResponse>;

export const DevGeoInspectQuery = z.object({
  provider: GeocodingProviderName.default("photon"),
  q: z.string().trim().min(2).max(200),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lon: z.coerce.number().min(-180).max(180).optional(),
  lang: GeocodingLang.default("ru"),
  limit: z.coerce.number().int().min(1).max(20).default(8),
});
export type DevGeoInspectQuery = z.infer<typeof DevGeoInspectQuery>;

export const DevGeoInspectResponse = z.object({
  provider: GeocodingProviderName,
  raw: z.unknown(),
  rawTookMs: z.number().int().nonnegative(),
  rawError: z.string().nullable(),
  normalized: AutocompleteResponse.nullable(),
  normalizedError: z.string().nullable(),
});
export type DevGeoInspectResponse = z.infer<typeof DevGeoInspectResponse>;
