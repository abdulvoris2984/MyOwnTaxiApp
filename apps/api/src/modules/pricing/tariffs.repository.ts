import type { LatLon } from "@taxi/contracts";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Sql } from "../../platform/db";
import type { TimeFactorRule } from "./eta-factor";
import type { TariffSpec } from "./fare-calculator";

export type ZoneSurchargeRule = {
  id: string;
  name: string;
  appliesTo: "pickup" | "dropoff" | "both";
  amountMinor: bigint;
  coordinates: [number, number][][][];
};

export type ActivePricingBundle = {
  tariffs: Array<
    TariffSpec & {
      freeWaitingS: number;
      waitingPerMinMinor: bigint;
      cancelFeeMinor: bigint;
      validFrom: string;
    }
  >;
  timeFactors: TimeFactorRule[];
  zoneSurcharges: ZoneSurchargeRule[];
};

type TariffRow = {
  id: string;
  vehicleClass: string;
  title: string;
  seats: number;
  version: number;
  currency: string;
  baseFareMinor: string;
  perKmMinor: string;
  perMinMinor: string;
  minFareMinor: string;
  roundingStepMinor: string;
  freeWaitingS: number;
  waitingPerMinMinor: string;
  cancelFeeMinor: string;
  validFrom: Date;
};

type TimeFactorRow = {
  id: string;
  daysMask: number;
  startLocal: string;
  endLocal: string;
  etaFactor: string;
  priority: number;
  label: string | null;
};

type ZoneSurchargeRow = {
  id: string;
  name: string;
  appliesTo: "pickup" | "dropoff" | "both";
  amountMinor: string;
  geometry: { type: "MultiPolygon"; coordinates: [number, number][][][] };
};

const TARIFFS_CACHE_TTL_S = 300;

type SerializedBundle = {
  tariffs: Array<
    Omit<
      ActivePricingBundle["tariffs"][number],
      | "baseFareMinor"
      | "perKmMinor"
      | "perMinMinor"
      | "minFareMinor"
      | "roundingStepMinor"
      | "waitingPerMinMinor"
      | "cancelFeeMinor"
    > & {
      baseFareMinor: string;
      perKmMinor: string;
      perMinMinor: string;
      minFareMinor: string;
      roundingStepMinor: string;
      waitingPerMinMinor: string;
      cancelFeeMinor: string;
    }
  >;
  timeFactors: TimeFactorRule[];
  zoneSurcharges: Array<Omit<ZoneSurchargeRule, "amountMinor"> & { amountMinor: string }>;
};

function serializeBundle(b: ActivePricingBundle): string {
  const payload: SerializedBundle = {
    tariffs: b.tariffs.map((t) => ({
      ...t,
      baseFareMinor: t.baseFareMinor.toString(),
      perKmMinor: t.perKmMinor.toString(),
      perMinMinor: t.perMinMinor.toString(),
      minFareMinor: t.minFareMinor.toString(),
      roundingStepMinor: t.roundingStepMinor.toString(),
      waitingPerMinMinor: t.waitingPerMinMinor.toString(),
      cancelFeeMinor: t.cancelFeeMinor.toString(),
    })),
    timeFactors: b.timeFactors,
    zoneSurcharges: b.zoneSurcharges.map((z) => ({
      ...z,
      amountMinor: z.amountMinor.toString(),
    })),
  };
  return JSON.stringify(payload);
}

function deserializeBundle(raw: string): ActivePricingBundle {
  const parsed = JSON.parse(raw) as SerializedBundle;
  return {
    tariffs: parsed.tariffs.map((t) => ({
      ...t,
      baseFareMinor: BigInt(t.baseFareMinor),
      perKmMinor: BigInt(t.perKmMinor),
      perMinMinor: BigInt(t.perMinMinor),
      minFareMinor: BigInt(t.minFareMinor),
      roundingStepMinor: BigInt(t.roundingStepMinor),
      waitingPerMinMinor: BigInt(t.waitingPerMinMinor),
      cancelFeeMinor: BigInt(t.cancelFeeMinor),
    })),
    timeFactors: parsed.timeFactors,
    zoneSurcharges: parsed.zoneSurcharges.map((z) => ({
      ...z,
      amountMinor: BigInt(z.amountMinor),
    })),
  };
}

export const activeTariffsCacheKey = (areaCode: string) => `tariffs:${areaCode}:active:v1`;

export async function loadPricingBundleAt(
  deps: { sql: Sql; redis: Redis; log: Logger },
  area: { id: string; code: string },
  at: Date,
  opts: { useCache: boolean },
): Promise<ActivePricingBundle> {
  const cacheKey = activeTariffsCacheKey(area.code);

  if (opts.useCache) {
    try {
      const cached = await deps.redis.get(cacheKey);
      if (cached) return deserializeBundle(cached);
    } catch (err) {
      deps.log.warn({ err: (err as Error).message }, "кэш тарифов недоступен — читаю из PostgreSQL");
    }
  }

  const [tariffRows, factorRows, zoneRows] = await Promise.all([
    deps.sql<TariffRow[]>`
      select
        t.id,
        t.vehicle_class as "vehicleClass",
        vc.title,
        vc.seats::int as seats,
        t.version,
        trim(t.currency) as currency,
        t.base_fare_minor::text as "baseFareMinor",
        t.per_km_minor::text as "perKmMinor",
        t.per_min_minor::text as "perMinMinor",
        t.min_fare_minor::text as "minFareMinor",
        t.rounding_step_minor::text as "roundingStepMinor",
        t.free_waiting_s as "freeWaitingS",
        t.waiting_per_min_minor::text as "waitingPerMinMinor",
        t.cancel_fee_minor::text as "cancelFeeMinor",
        t.valid_from as "validFrom"
      from pricing.tariffs t
      join pricing.vehicle_classes vc on vc.code = t.vehicle_class
      where t.service_area_id = ${area.id}::uuid
        and vc.is_active
        and tstzrange(t.valid_from, t.valid_to, '[)') @> ${at}::timestamptz
      order by vc.sort_order asc
    `,
    deps.sql<TimeFactorRow[]>`
      select
        id,
        days_mask::int as "daysMask",
        start_local::text as "startLocal",
        end_local::text as "endLocal",
        eta_factor::text as "etaFactor",
        priority::int as priority,
        label
      from pricing.time_factors
      where service_area_id = ${area.id}::uuid
      order by priority desc
    `,
    deps.sql<ZoneSurchargeRow[]>`
      select
        id,
        name,
        applies_to as "appliesTo",
        amount_minor::text as "amountMinor",
        ST_AsGeoJSON(zone, 6)::json as geometry
      from pricing.zone_surcharges
      where service_area_id = ${area.id}::uuid and is_active
      order by name asc
    `,
  ]);

  const bundle: ActivePricingBundle = {
    tariffs: tariffRows.map((r) => ({
      id: r.id,
      vehicleClass: r.vehicleClass,
      title: r.title,
      seats: r.seats,
      version: r.version,
      currency: r.currency,
      baseFareMinor: BigInt(r.baseFareMinor),
      perKmMinor: BigInt(r.perKmMinor),
      perMinMinor: BigInt(r.perMinMinor),
      minFareMinor: BigInt(r.minFareMinor),
      roundingStepMinor: BigInt(r.roundingStepMinor),
      freeWaitingS: r.freeWaitingS,
      waitingPerMinMinor: BigInt(r.waitingPerMinMinor),
      cancelFeeMinor: BigInt(r.cancelFeeMinor),
      validFrom: new Date(r.validFrom).toISOString(),
    })),
    timeFactors: factorRows.map((f) => ({
      id: f.id,
      daysMask: f.daysMask,
      startLocal: f.startLocal,
      endLocal: f.endLocal,
      etaFactor: Number(f.etaFactor),
      priority: f.priority,
      label: f.label,
    })),
    zoneSurcharges: zoneRows.map((z) => ({
      id: z.id,
      name: z.name,
      appliesTo: z.appliesTo,
      amountMinor: BigInt(z.amountMinor),
      coordinates: z.geometry.coordinates,
    })),
  };

  if (opts.useCache) {
    try {
      await deps.redis.set(cacheKey, serializeBundle(bundle), "EX", TARIFFS_CACHE_TTL_S);
    } catch {
      // не страшно
    }
  }

  return bundle;
}

export type QuoteInsertRecord = {
  id: string;
  quoteGroupId: string;
  userId: string;
  serviceAreaId: string;
  vehicleClass: string;
  tariffId: string;
  pickup: LatLon;
  dropoff: LatLon;
  pickupSnapped: LatLon;
  dropoffSnapped: LatLon;
  pickupTitle: string | null;
  dropoffTitle: string | null;
  routeDistanceM: number;
  routeDurationS: number;
  etaFactor: number;
  routePolyline6: string;
  priceMinor: number;
  currency: string;
  breakdown: unknown;
  approximate: boolean;
  createdAt: Date;
  expiresAt: Date;
};

export async function insertQuoteGroup(sql: Sql, records: readonly QuoteInsertRecord[]): Promise<void> {
  await sql.begin(async (tx) => {
    // В postgres.js транзакционный клиент tx вызывается как шаблонный тег через tx.unsafe / приведение к Sql
    const q = tx as unknown as Sql;
    for (const r of records) {
      await q`
        insert into pricing.fare_quotes (
          id, quote_group_id, user_id, service_area_id, vehicle_class, tariff_id,
          pickup, dropoff, pickup_snapped, dropoff_snapped, pickup_title, dropoff_title,
          route_distance_m, route_duration_s, eta_factor, route_polyline6,
          surge_multiplier, price_minor, currency, breakdown, approximate,
          created_at, expires_at
        )
        values (
          ${r.id}::uuid,
          ${r.quoteGroupId}::uuid,
          ${r.userId}::uuid,
          ${r.serviceAreaId}::uuid,
          ${r.vehicleClass},
          ${r.tariffId}::uuid,
          ST_SetSRID(ST_MakePoint(${r.pickup.lon}, ${r.pickup.lat}), 4326)::geography,
          ST_SetSRID(ST_MakePoint(${r.dropoff.lon}, ${r.dropoff.lat}), 4326)::geography,
          ST_SetSRID(ST_MakePoint(${r.pickupSnapped.lon}, ${r.pickupSnapped.lat}), 4326)::geography,
          ST_SetSRID(ST_MakePoint(${r.dropoffSnapped.lon}, ${r.dropoffSnapped.lat}), 4326)::geography,
          ${r.pickupTitle},
          ${r.dropoffTitle},
          ${r.routeDistanceM},
          ${r.routeDurationS},
          ${r.etaFactor},
          ${r.routePolyline6},
          1.00,
          ${r.priceMinor},
          ${r.currency},
          ${q.json(r.breakdown as never)},
          ${r.approximate},
          ${r.createdAt},
          ${r.expiresAt}
        )
      `;
    }
  });
}

type StoredQuoteRow = {
  id: string;
  quoteGroupId: string;
  vehicleClass: string;
  tariffId: string;
  priceMinor: string;
  currency: string;
  approximate: boolean;
  expiresAt: Date;
  consumedAt: Date | null;
};

export async function findQuoteForUser(sql: Sql, userId: string, quoteId: string): Promise<StoredQuoteRow | null> {
  const [row] = await sql<StoredQuoteRow[]>`
    select
      id,
      quote_group_id as "quoteGroupId",
      vehicle_class as "vehicleClass",
      tariff_id as "tariffId",
      price_minor::text as "priceMinor",
      trim(currency) as currency,
      approximate,
      expires_at as "expiresAt",
      consumed_at as "consumedAt"
    from pricing.fare_quotes
    where id = ${quoteId}::uuid and user_id = ${userId}::uuid
    limit 1
  `;
  return row ?? null;
}
