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

type NominatimAddress = {
  house_number?: string;
  road?: string;
  pedestrian?: string;
  suburb?: string;
  neighbourhood?: string;
  city_district?: string;
  borough?: string;
  city?: string;
  town?: string;
  village?: string;
  state?: string;
  postcode?: string;
  country?: string;
  country_code?: string;
};

type NominatimItem = {
  place_id?: number;
  osm_type?: string; // "node" | "way" | "relation"
  osm_id?: number | string;
  /** У Nominatim координаты приходят СТРОКАМИ! */
  lat?: string;
  lon?: string;
  category?: string;
  type?: string;
  addresstype?: string;
  place_rank?: number;
  name?: string;
  display_name?: string;
  address?: NominatimAddress;
  /** У Nominatim порядок: [minLat, maxLat, minLon, maxLon], и все четыре элемента — СТРОКИ! */
  boundingbox?: [string, string, string, string];
};

const OSM_TYPE_SHORT: Record<string, string> = {
  node: "N",
  way: "W",
  relation: "R",
};

const POI_CATEGORIES = new Set([
  "amenity",
  "shop",
  "tourism",
  "leisure",
  "historic",
  "aeroway",
  "railway",
  "office",
  "healthcare",
]);

function classifyNominatim(item: NominatimItem): { category: PlaceCategory; precision: PlacePrecision } {
  const addr = item.address;
  const hasHouse = Boolean(addr?.house_number?.trim());
  const rank = item.place_rank ?? 0;

  if (item.category && POI_CATEGORIES.has(item.category) && item.name?.trim()) {
    return { category: "poi", precision: hasHouse || rank >= 28 ? "house" : "street" };
  }
  if (hasHouse || item.addresstype === "building" || item.addresstype === "house" || rank >= 28) {
    return { category: "house", precision: "house" };
  }
  if (item.category === "highway" || item.addresstype === "road" || (rank >= 25 && rank < 28)) {
    return { category: "street", precision: "street" };
  }
  return { category: "locality", precision: "area" };
}

export function mapNominatimItem(item: NominatimItem, rank = 0): ProviderCandidate | null {
  const lat = Number(item.lat);
  const lon = Number(item.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  const addr = item.address ?? {};
  const street = (addr.road ?? addr.pedestrian)?.trim();
  const house = addr.house_number?.trim();
  const city = (addr.city ?? addr.town ?? addr.village)?.trim();
  const district = (addr.city_district ?? addr.borough ?? addr.suburb ?? addr.neighbourhood)?.trim();
  const name = item.name?.trim();

  const { category, precision } = classifyNominatim(item);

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
  } else if (street) {
    title = street;
  } else if (name) {
    title = name;
  } else if (item.display_name) {
    title = item.display_name.split(",")[0]?.trim() ?? null;
  }
  if (!title) return null;

  for (const part of [city, district, addr.state?.trim()]) {
    if (part && part !== title && !subParts.includes(part)) {
      subParts.push(part);
    }
  }

  const osmShort = (item.osm_type ? OSM_TYPE_SHORT[item.osm_type.toLowerCase()] : undefined) ?? "N";
  const providerRef =
    item.osm_id !== undefined ? `osm:${osmShort}:${item.osm_id}` : `coords:${lat.toFixed(6)},${lon.toFixed(6)}`;

  let bbox: [number, number, number, number] | null = null;
  if (Array.isArray(item.boundingbox) && item.boundingbox.length === 4) {
    const [minLat, maxLat, minLon, maxLon] = item.boundingbox.map(Number);
    if (
      minLat !== undefined &&
      maxLat !== undefined &&
      minLon !== undefined &&
      maxLon !== undefined &&
      [minLat, maxLat, minLon, maxLon].every(Number.isFinite)
    ) {
      bbox = [
        roundCoord(Math.min(minLon, maxLon)),
        roundCoord(Math.min(minLat, maxLat)),
        roundCoord(Math.max(minLon, maxLon)),
        roundCoord(Math.max(minLat, maxLat)),
      ];
    }
  }

  const address: PlaceAddress = {
    ...(house ? { houseNumber: house } : {}),
    ...(street ? { street } : {}),
    ...(district ? { district } : {}),
    ...(city ? { city } : {}),
    ...(addr.state ? { state: addr.state } : {}),
    ...(addr.postcode ? { postcode: addr.postcode } : {}),
    ...(addr.country ? { country: addr.country } : {}),
    ...(addr.country_code ? { countryCode: addr.country_code.toUpperCase() } : {}),
  };

  return {
    provider: "nominatim",
    providerRef,
    title,
    subtitle: subParts.length > 0 ? subParts.join(", ") : null,
    category,
    precision,
    address,
    location: roundLatLon({ lat, lon }),
    bbox,
    providerRank: rank,
  };
}

export function mapNominatimList(payload: unknown): ProviderCandidate[] {
  if (!Array.isArray(payload)) return [];
  const out: ProviderCandidate[] = [];
  for (const raw of payload) {
    const mapped = mapNominatimItem((raw ?? {}) as NominatimItem, out.length);
    if (mapped) out.push(mapped);
  }
  return out;
}

export class NominatimProvider implements GeocodingProvider {
  readonly name = "nominatim" as const;
  readonly enabled: boolean;
  readonly baseUrl: string | null;
  private readonly userAgent: string;

  constructor(opts: { baseUrl: string | null; userAgent: string }) {
    this.baseUrl = opts.baseUrl ? opts.baseUrl.replace(/\/$/, "") : null;
    this.enabled = Boolean(this.baseUrl);
    this.userAgent = opts.userAgent;
  }

  private requireBaseUrl(): string {
    if (!this.baseUrl) {
      throw new Error("Провайдер Nominatim не настроен (NOMINATIM_URL пуст)");
    }
    return this.baseUrl;
  }

  private acceptLanguage(lang: string): string {
    if (lang === "default") return "ru,uz;q=0.9,en;q=0.7";
    return lang === "ru" ? "ru,uz;q=0.8,en;q=0.6" : `${lang},ru;q=0.8,uz;q=0.7`;
  }

  async fetchRawAutocomplete(params: AutocompleteProviderParams): Promise<unknown> {
    const base = this.requireBaseUrl();
    const url = new URL(`${base}/search`);
    url.searchParams.set("q", params.query);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    url.searchParams.set("countrycodes", "uz");
    url.searchParams.set("limit", String(params.limit));
    // Прямоугольник предпочтения ~50 км вокруг точки смещения (без bounded=1, чтобы не резать пригороды)
    const d = 0.35;
    url.searchParams.set(
      "viewbox",
      `${(params.bias.lon - d).toFixed(4)},${(params.bias.lat + d).toFixed(4)},${(params.bias.lon + d).toFixed(4)},${(params.bias.lat - d).toFixed(4)}`,
    );

    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "Accept-Language": this.acceptLanguage(params.lang),
        "User-Agent": this.userAgent,
      },
      signal: combineSignals(params.timeoutMs, params.signal),
    });
    if (!res.ok) {
      throw new Error(`Nominatim HTTP ${res.status}`);
    }
    return res.json();
  }

  async autocomplete(params: AutocompleteProviderParams): Promise<ProviderCandidate[]> {
    const json = await this.fetchRawAutocomplete(params);
    return mapNominatimList(json);
  }

  async reverse(params: ReverseProviderParams): Promise<ProviderCandidate | null> {
    const base = this.requireBaseUrl();
    const url = new URL(`${base}/reverse`);
    url.searchParams.set("lat", params.point.lat.toFixed(6));
    url.searchParams.set("lon", params.point.lon.toFixed(6));
    url.searchParams.set("zoom", "18");
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");

    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "Accept-Language": this.acceptLanguage(params.lang),
        "User-Agent": this.userAgent,
      },
      signal: combineSignals(params.timeoutMs, params.signal),
    });
    if (!res.ok) {
      throw new Error(`Nominatim reverse HTTP ${res.status}`);
    }
    const raw = (await res.json()) as NominatimItem & { error?: string };
    if (raw.error) return null;
    return mapNominatimItem(raw, 0);
  }

  async lookup(providerRef: string, opts: { lang: string; timeoutMs: number }): Promise<ProviderCandidate | null> {
    const match = /^osm:([NWR]):(\d+)$/i.exec(providerRef);
    if (!match) return null;
    const base = this.requireBaseUrl();
    const url = new URL(`${base}/lookup`);
    url.searchParams.set("osm_ids", `${match[1]?.toUpperCase()}${match[2]}`);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");

    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "Accept-Language": this.acceptLanguage(opts.lang),
        "User-Agent": this.userAgent,
      },
      signal: combineSignals(opts.timeoutMs),
    });
    if (!res.ok) return null;
    const list = mapNominatimList(await res.json());
    return list[0] ?? null;
  }
}
