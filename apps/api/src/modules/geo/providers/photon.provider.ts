import type { PlaceAddress, PlaceCategory, PlacePrecision } from "@taxi/contracts";
import {
  type AutocompleteProviderParams,
  combineSignals,
  type GeocodingProvider,
  type ProviderCandidate,
  type ReverseProviderParams,
  roundCoord,
  roundLatLon,
} from "./types";

type PhotonProperties = {
  osm_type?: string;
  osm_id?: number | string;
  osm_key?: string;
  osm_value?: string;
  type?: string;
  name?: string;
  housenumber?: string;
  street?: string;
  district?: string;
  locality?: string;
  city?: string;
  state?: string;
  postcode?: string;
  country?: string;
  countrycode?: string;
  /** У Photon порядок: [minLon, maxLat, maxLon, minLat] — север и юг переставлены! */
  extent?: [number, number, number, number];
};

type PhotonFeature = {
  type?: string;
  geometry?: { type?: string; coordinates?: [number, number] };
  properties?: PhotonProperties;
};

type PhotonCollection = {
  type?: string;
  features?: PhotonFeature[];
};

const POI_OSM_KEYS = new Set([
  "amenity",
  "shop",
  "tourism",
  "leisure",
  "historic",
  "aeroway",
  "railway",
  "public_transport",
  "office",
  "healthcare",
  "craft",
]);

const AREA_TYPES = new Set(["district", "locality", "city", "county", "state", "country"]);

function classifyPhotonFeature(p: PhotonProperties): { category: PlaceCategory; precision: PlacePrecision } {
  const hasHouse = Boolean(p.housenumber?.trim());
  const hasDistinctPoiName = Boolean(p.name?.trim() && p.name.trim() !== p.street?.trim());

  if (p.osm_key && POI_OSM_KEYS.has(p.osm_key) && hasDistinctPoiName) {
    return { category: "poi", precision: hasHouse || p.type === "house" ? "house" : "street" };
  }
  if (hasHouse || p.type === "house") {
    return { category: "house", precision: "house" };
  }
  if (p.type === "street" || p.osm_key === "highway") {
    return { category: "street", precision: "street" };
  }
  if ((p.type && AREA_TYPES.has(p.type)) || p.osm_key === "place" || p.osm_key === "boundary") {
    return { category: "locality", precision: "area" };
  }
  if (hasDistinctPoiName) {
    return { category: "poi", precision: "street" };
  }
  return { category: "locality", precision: "area" };
}

function buildTitleAndSubtitle(
  p: PhotonProperties,
  category: PlaceCategory,
): { title: string | null; subtitle: string | null } {
  const name = p.name?.trim();
  const street = p.street?.trim();
  const house = p.housenumber?.trim();

  let title: string | null = null;
  const subParts: string[] = [];

  if (category === "poi" && name) {
    title = name;
    if (street && house) subParts.push(`${street}, ${house}`);
    else if (street) subParts.push(street);
  } else if (street && house) {
    title = `${street}, ${house}`;
  } else if (name && house && name !== house) {
    title = `${name}, ${house}`;
  } else if (name) {
    title = name;
  } else if (street) {
    title = street;
  } else if (p.locality?.trim()) {
    title = p.locality.trim();
  } else if (p.district?.trim()) {
    title = p.district.trim();
  } else if (p.city?.trim()) {
    title = p.city.trim();
  }

  if (!title) return { title: null, subtitle: null };

  for (const part of [p.city, p.district, p.locality]) {
    const clean = part?.trim();
    if (clean && clean !== title && !subParts.includes(clean)) {
      subParts.push(clean);
    }
  }
  if (subParts.length === 0 && p.state?.trim() && p.state.trim() !== title) {
    subParts.push(p.state.trim());
  }

  return {
    title,
    subtitle: subParts.length > 0 ? subParts.join(", ") : null,
  };
}

/** Чистый маппер ответа Photon → список наших кандидатов (покрыт юнит-тестами на реальных фикстурах Ташкента). */
export function mapPhotonCollection(payload: unknown): ProviderCandidate[] {
  const fc = (payload ?? {}) as PhotonCollection;
  if (!Array.isArray(fc.features)) return [];

  const result: ProviderCandidate[] = [];
  for (const feat of fc.features) {
    const coords = feat.geometry?.coordinates;
    const p = feat.properties;
    if (!Array.isArray(coords) || coords.length < 2 || !p) continue;
    const [lon, lat] = coords;
    if (typeof lon !== "number" || typeof lat !== "number" || !Number.isFinite(lon) || !Number.isFinite(lat)) {
      continue;
    }

    const { category, precision } = classifyPhotonFeature(p);
    const { title, subtitle } = buildTitleAndSubtitle(p, category);
    if (!title) continue;

    const osmType = (p.osm_type ?? "N").toUpperCase();
    const providerRef =
      p.osm_id !== undefined ? `osm:${osmType}:${p.osm_id}` : `coords:${lat.toFixed(6)},${lon.toFixed(6)}`;

    // У Photon extent имеет порядок [minLon, maxLat, maxLon, minLat] → приводим к [minLon, minLat, maxLon, maxLat]
    let bbox: [number, number, number, number] | null = null;
    if (Array.isArray(p.extent) && p.extent.length === 4 && p.extent.every((n) => typeof n === "number")) {
      const [minLon, maxLat, maxLon, minLat] = p.extent;
      bbox = [
        roundCoord(Math.min(minLon, maxLon)),
        roundCoord(Math.min(minLat, maxLat)),
        roundCoord(Math.max(minLon, maxLon)),
        roundCoord(Math.max(minLat, maxLat)),
      ];
    }

    const address: PlaceAddress = {
      ...(p.housenumber ? { houseNumber: p.housenumber } : {}),
      ...(p.street ? { street: p.street } : {}),
      ...(p.district ? { district: p.district } : {}),
      ...(p.locality ? { locality: p.locality } : {}),
      ...(p.city ? { city: p.city } : {}),
      ...(p.state ? { state: p.state } : {}),
      ...(p.postcode ? { postcode: p.postcode } : {}),
      ...(p.country ? { country: p.country } : {}),
      ...(p.countrycode ? { countryCode: p.countrycode.toUpperCase() } : {}),
    };

    result.push({
      provider: "photon",
      providerRef,
      title,
      subtitle,
      category,
      precision,
      address,
      location: roundLatLon({ lat, lon }),
      bbox,
      providerRank: result.length,
    });
  }
  return result;
}

export class PhotonProvider implements GeocodingProvider {
  readonly name = "photon" as const;
  readonly enabled = true;
  readonly baseUrl: string;
  private readonly userAgent: string;

  constructor(opts: { baseUrl: string; userAgent: string }) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.userAgent = opts.userAgent;
  }

  async fetchRawAutocomplete(params: AutocompleteProviderParams): Promise<unknown> {
    const url = new URL(`${this.baseUrl}/api`);
    url.searchParams.set("q", params.query);
    url.searchParams.set("lat", params.bias.lat.toFixed(6));
    url.searchParams.set("lon", params.bias.lon.toFixed(6));
    url.searchParams.set("zoom", "14");
    url.searchParams.set("location_bias_scale", "0.3");
    url.searchParams.set("limit", String(Math.min(25, Math.max(params.limit, 10))));
    if (params.lang !== "default") {
      url.searchParams.set("lang", params.lang);
    }

    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": this.userAgent },
      signal: combineSignals(params.timeoutMs, params.signal),
    });
    if (!res.ok) {
      throw new Error(`Photon HTTP ${res.status}`);
    }
    return res.json();
  }

  async autocomplete(params: AutocompleteProviderParams): Promise<ProviderCandidate[]> {
    const json = await this.fetchRawAutocomplete(params);
    return mapPhotonCollection(json);
  }

  async reverse(params: ReverseProviderParams): Promise<ProviderCandidate | null> {
    const url = new URL(`${this.baseUrl}/reverse`);
    url.searchParams.set("lat", params.point.lat.toFixed(6));
    url.searchParams.set("lon", params.point.lon.toFixed(6));
    url.searchParams.set("radius", "0.2"); // в километрах: 200 м вокруг пина
    url.searchParams.set("limit", "5");
    if (params.lang !== "default") {
      url.searchParams.set("lang", params.lang);
    }

    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": this.userAgent },
      signal: combineSignals(params.timeoutMs, params.signal),
    });
    if (!res.ok) {
      throw new Error(`Photon reverse HTTP ${res.status}`);
    }
    const candidates = mapPhotonCollection(await res.json());
    if (candidates.length === 0) return null;

    // Если прямо рядом с пешеходной дорожкой/лестницей есть адрес дома или POI, предпочитаем его
    const houseOrPoi = candidates.find((c) => c.precision === "house" || c.category === "poi");
    return houseOrPoi ?? candidates[0] ?? null;
  }
}
