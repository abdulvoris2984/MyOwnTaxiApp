import type {
  CreateQuotesBody,
  CreateQuotesResponse,
  DevSimulatePricingBody,
  DevSimulatePricingResponse,
  LatLon,
  PublicTariffList,
  QuoteOption,
  QuoteStatusResponse,
  ServiceAreaFeature,
  SurgeQuoteInfo,
} from "@taxi/contracts";
import { isPointInMultiPolygon } from "@taxi/geo";
import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import { consumeTokenBucket } from "../../platform/rate-limit/token-bucket";
import { getServiceAreas } from "../geo";
import type { EtaMultiplierContext, RoutingService } from "../routing";
import { resolveEtaFactor } from "./eta-factor";
import { calculateFare, type MatchedZoneSurcharge } from "./fare-calculator";
import {
  findQuoteForUser,
  insertQuoteGroup,
  loadPricingBundleAt,
  type QuoteInsertRecord,
  type ZoneSurchargeRule,
} from "./tariffs.repository";

const QUOTE_TTL_S = 300; // 5 минут
const SURGE_QUOTE_TTL_S = 120; // 2 минуты при активном surge (§11.1-E)
const QUOTES_RATE_BUCKET = { capacity: 10, refillPerSec: 2, ttlS: 60 };

function matchZoneSurcharges(
  zones: readonly ZoneSurchargeRule[],
  pickup: LatLon | undefined,
  dropoff: LatLon | undefined,
): MatchedZoneSurcharge[] {
  const matched: MatchedZoneSurcharge[] = [];
  for (const z of zones) {
    const inPickup = pickup ? isPointInMultiPolygon(pickup, z.coordinates) : false;
    const inDropoff = dropoff ? isPointInMultiPolygon(dropoff, z.coordinates) : false;
    const hit =
      (z.appliesTo === "pickup" && inPickup) ||
      (z.appliesTo === "dropoff" && inDropoff) ||
      (z.appliesTo === "both" && (inPickup || inDropoff));

    if (hit) {
      matched.push({ id: z.id, name: z.name, amountMinor: z.amountMinor });
    }
  }
  return matched;
}

export type NearestEtaLookup = (lat: number, lon: number, vehicleClass: string) => Promise<number | null>;
export type SurgeQuoteLookup = (
  areaCode: string,
  pickup: LatLon,
) => Promise<{
  multiplier: number;
  cell: string;
  version: number;
  requiresConfirmation: boolean;
  explanation: string;
}>;
export type DemandRecorderFn = (areaCode: string, pickup: LatLon, userId: string) => Promise<unknown>;

export class PricingService {
  private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">;
  private readonly routing: RoutingService;
  private nearestEtaLookup?: NearestEtaLookup;
  private surgeLookup?: SurgeQuoteLookup;
  private demandRecorder?: DemandRecorderFn;

  constructor(deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">, routing: RoutingService) {
    this.deps = deps;
    this.routing = routing;
  }

  setNearestEtaLookup(fn: NearestEtaLookup): void {
    this.nearestEtaLookup = fn;
  }

  setSurgeHooks(hooks: { lookup: SurgeQuoteLookup; recordDemand: DemandRecorderFn }): void {
    this.surgeLookup = hooks.lookup;
    this.demandRecorder = hooks.recordDemand;
  }

  private async resolveArea(requestedCode?: string): Promise<ServiceAreaFeature> {
    const code = requestedCode ?? this.deps.config.serviceArea;
    const { body } = await getServiceAreas(this.deps);
    const area = body.features.find((f) => f.properties.code === code) ?? body.features[0];
    if (!area) {
      throw new DomainError("NOT_FOUND", `Зона обслуживания «${code}» не найдена`, 404);
    }
    return area;
  }

  async resolveCurrentEtaContext(areaCode?: string): Promise<EtaMultiplierContext> {
    const area = await this.resolveArea(areaCode);
    const now = this.deps.clock.now();
    const bundle = await loadPricingBundleAt(this.deps, { id: area.id, code: area.properties.code }, now, {
      useCache: true,
    });
    const resolved = resolveEtaFactor(bundle.timeFactors, now, area.properties.timezone);
    return { etaFactor: resolved.etaFactor, etaLabel: resolved.label };
  }

  async getPublicTariffs(areaCode?: string): Promise<PublicTariffList> {
    const area = await this.resolveArea(areaCode);
    const now = this.deps.clock.now();
    const bundle = await loadPricingBundleAt(this.deps, { id: area.id, code: area.properties.code }, now, {
      useCache: true,
    });

    return {
      serviceArea: area.properties.code,
      timezone: area.properties.timezone,
      currency: area.properties.currency,
      items: bundle.tariffs.map((t) => ({
        tariffId: t.id,
        vehicleClass: t.vehicleClass,
        title: t.title,
        seats: t.seats,
        version: t.version,
        currency: t.currency,
        baseFareMinor: Number(t.baseFareMinor),
        perKmMinor: Number(t.perKmMinor),
        perMinMinor: Number(t.perMinMinor),
        minFareMinor: Number(t.minFareMinor),
        roundingStepMinor: Number(t.roundingStepMinor),
        freeWaitingS: t.freeWaitingS,
        waitingPerMinMinor: Number(t.waitingPerMinMinor),
        cancelFeeMinor: Number(t.cancelFeeMinor),
        validFrom: t.validFrom,
      })),
      zoneSurcharges: bundle.zoneSurcharges.map((z) => ({
        id: z.id,
        name: z.name,
        appliesTo: z.appliesTo,
        amountMinor: Number(z.amountMinor),
      })),
    };
  }

  async createQuotes(userId: string, body: CreateQuotesBody): Promise<CreateQuotesResponse> {
    const rl = await consumeTokenBucket(
      { redis: this.deps.redis, clock: this.deps.clock, log: this.deps.log },
      `rl:tb:quotes:${userId}`,
      QUOTES_RATE_BUCKET,
    );
    if (!rl.allowed) {
      throw new DomainError(
        "RATE_LIMITED",
        "Слишком частый пересчёт тарифов — подождите секунду",
        429,
        { retryAfterS: rl.retryAfterS },
        { "retry-after": String(rl.retryAfterS) },
      );
    }

    const { body: areasCollection } = await getServiceAreas(this.deps);
    const pickupArea = areasCollection.features.find((a) =>
      isPointInMultiPolygon({ lat: body.pickup.lat, lon: body.pickup.lon }, a.geometry.coordinates),
    );
    if (!pickupArea) {
      throw new DomainError(
        "PICKUP_OUTSIDE_SERVICE_AREA",
        "Точка подачи находится за пределами зоны обслуживания — выберите место подачи внутри города",
        422,
      );
    }

    const dropoffInsideSameArea = isPointInMultiPolygon(
      { lat: body.dropoff.lat, lon: body.dropoff.lon },
      pickupArea.geometry.coordinates,
    );
    const dropoffOutsideServiceArea = !dropoffInsideSameArea;

    const now = this.deps.clock.now();
    const bundle = await loadPricingBundleAt(this.deps, { id: pickupArea.id, code: pickupArea.properties.code }, now, {
      useCache: true,
    });
    if (bundle.tariffs.length === 0) {
      throw new DomainError("SERVICE_UNAVAILABLE", "Для зоны обслуживания не настроены активные тарифы", 503);
    }

    const etaResolved = resolveEtaFactor(bundle.timeFactors, now, pickupArea.properties.timezone);
    const routeRes = await this.routing.computeRoute(
      {
        pickup: { lat: body.pickup.lat, lon: body.pickup.lon },
        dropoff: { lat: body.dropoff.lat, lon: body.dropoff.lon },
        alternatives: true,
        steps: false,
        approach: "curb",
      },
      {
        eta: { etaFactor: etaResolved.etaFactor, etaLabel: etaResolved.label },
        allowApproximateFallback: true,
      },
    );

    const chosenRoute = routeRes.routes.find((r) => r.id === body.routeId) ?? routeRes.routes[0];
    if (!chosenRoute) {
      throw new DomainError("ROUTE_NOT_FOUND", "Не удалось выбрать маршрут для расчёта цены", 422);
    }

    const surcharges = matchZoneSurcharges(bundle.zoneSurcharges, body.pickup, body.dropoff);
    const quoteGroupId = newId();

    // Фаза 11: записываем уникальный сигнал спроса (HLL) и читаем коэффициент surge для точки подачи
    if (this.demandRecorder) {
      await this.demandRecorder(pickupArea.properties.code, body.pickup, userId).catch(() => undefined);
    }
    const surgeCtx = this.surgeLookup
      ? await this.surgeLookup(pickupArea.properties.code, body.pickup).catch(() => null)
      : null;
    const surgeMultiplier = surgeCtx?.multiplier ?? 1.0;
    const ttlS = surgeMultiplier > 1.0 ? SURGE_QUOTE_TTL_S : QUOTE_TTL_S;
    const expiresAt = new Date(now.getTime() + ttlS * 1_000);
    const orderable = !routeRes.approximate;

    const dbRecords: QuoteInsertRecord[] = [];
    const options: QuoteOption[] = [];

    for (const tariff of bundle.tariffs) {
      const baseCalc =
        surgeMultiplier > 1.0
          ? calculateFare({
              tariff,
              distanceM: chosenRoute.distanceM,
              durationS: chosenRoute.durationS,
              etaFactor: etaResolved.etaFactor,
              zoneSurcharges: surcharges,
              dropoffOutsideServiceArea,
              surgeMultiplier: 1.0,
            })
          : null;

      const calc = calculateFare({
        tariff,
        distanceM: chosenRoute.distanceM,
        durationS: chosenRoute.durationS,
        etaFactor: etaResolved.etaFactor,
        zoneSurcharges: surcharges,
        dropoffOutsideServiceArea,
        surgeMultiplier,
      });

      const surgeInfo: SurgeQuoteInfo | undefined =
        surgeCtx && surgeMultiplier > 1.0
          ? {
              multiplier: surgeMultiplier,
              cell: surgeCtx.cell,
              version: surgeCtx.version,
              requiresConfirmation: surgeCtx.requiresConfirmation,
              basePriceMinor: baseCalc?.priceMinor ?? calc.priceMinor,
              explanation: surgeCtx.explanation,
            }
          : undefined;

      const quoteId = newId();
      dbRecords.push({
        id: quoteId,
        quoteGroupId,
        userId,
        serviceAreaId: pickupArea.id,
        vehicleClass: tariff.vehicleClass,
        tariffId: tariff.id,
        pickup: { lat: body.pickup.lat, lon: body.pickup.lon },
        dropoff: { lat: body.dropoff.lat, lon: body.dropoff.lon },
        pickupSnapped: { lat: routeRes.snapped.pickup.lat, lon: routeRes.snapped.pickup.lon },
        dropoffSnapped: { lat: routeRes.snapped.dropoff.lat, lon: routeRes.snapped.dropoff.lon },
        pickupTitle: body.pickup.title ?? null,
        dropoffTitle: body.dropoff.title ?? null,
        routeDistanceM: chosenRoute.distanceM,
        routeDurationS: chosenRoute.durationS,
        etaFactor: etaResolved.etaFactor,
        routePolyline6: chosenRoute.polyline6,
        surgeMultiplier,
        surgeVersion: surgeCtx?.version ?? null,
        surgeCell: surgeCtx?.cell ?? null,
        priceMinor: calc.priceMinor,
        currency: tariff.currency,
        breakdown: calc.breakdown,
        approximate: routeRes.approximate,
        createdAt: now,
        expiresAt,
      });

      const etaToPickupS = this.nearestEtaLookup
        ? await this.nearestEtaLookup(body.pickup.lat, body.pickup.lon, tariff.vehicleClass).catch(() => null)
        : null;

      options.push({
        vehicleClass: tariff.vehicleClass,
        title: tariff.title,
        seats: tariff.seats,
        quoteId,
        tariffId: tariff.id,
        tariffVersion: tariff.version,
        priceMinor: calc.priceMinor,
        currency: tariff.currency,
        orderable,
        approximate: routeRes.approximate,
        etaToPickupS,
        ...(surgeInfo ? { surge: surgeInfo } : {}),
        breakdown: calc.breakdown,
      });
    }

    await insertQuoteGroup(this.deps.sql, dbRecords);

    // Быстрый оперативный кэш активных котировок в Redis (истина всегда в PostgreSQL, ADR 0002)
    try {
      const multi = this.deps.redis.multi();
      for (const opt of options) {
        const key = `quote:${opt.quoteId}`;
        multi.hset(key, {
          userId,
          quoteGroupId,
          priceMinor: String(opt.priceMinor),
          currency: opt.currency,
          tariffId: opt.tariffId,
          vehicleClass: opt.vehicleClass,
          expiresAt: expiresAt.toISOString(),
          approximate: opt.approximate ? "1" : "0",
        });
        multi.expire(key, QUOTE_TTL_S);
      }
      await multi.exec();
    } catch {
      // даже без Redis котировки надёжно записаны в pricing.fare_quotes
    }

    const warnings = [...routeRes.warnings];
    if (dropoffOutsideServiceArea) {
      warnings.push("Точка назначения находится за границей зоны города — применён пригородный тариф (+25% к пробегу)");
    }

    this.deps.log.info(
      {
        quoteGroupId,
        routeId: chosenRoute.id,
        distanceM: chosenRoute.distanceM,
        etaFactor: etaResolved.etaFactor,
        approximate: routeRes.approximate,
        optionsCount: options.length,
      },
      "pricing.quotes.created",
    );

    return {
      quoteGroupId,
      expiresAt: expiresAt.toISOString(),
      route: {
        selectedRouteId: chosenRoute.id,
        distanceM: chosenRoute.distanceM,
        durationS: chosenRoute.durationS,
        etaS: chosenRoute.etaS,
        etaFactor: etaResolved.etaFactor,
        etaLabel: etaResolved.label,
        polyline6: chosenRoute.polyline6,
        bbox: chosenRoute.bbox,
        alternatives: routeRes.routes,
        snapped: routeRes.snapped,
        warnings,
        dropoffOutsideServiceArea,
      },
      options,
    };
  }

  async getQuoteStatus(userId: string, quoteId: string): Promise<QuoteStatusResponse> {
    const row = await findQuoteForUser(this.deps.sql, userId, quoteId);
    if (!row) {
      // Чужой или несуществующий quote → 404 NOT_FOUND (защита от BOLA, не раскрываем существование)
      throw new DomainError("NOT_FOUND", "Предложение цены не найдено", 404);
    }

    const nowMs = this.deps.clock.now().getTime();
    const expMs = new Date(row.expiresAt).getTime();
    const status: QuoteStatusResponse["status"] =
      row.consumedAt !== null ? "consumed" : expMs <= nowMs ? "expired" : "active";

    return {
      quoteId: row.id,
      quoteGroupId: row.quoteGroupId,
      vehicleClass: row.vehicleClass,
      tariffId: row.tariffId,
      status,
      orderable: status === "active" && !row.approximate,
      approximate: row.approximate,
      expiresAt: new Date(row.expiresAt).toISOString(),
      priceMinor: Number(row.priceMinor),
      currency: row.currency,
    };
  }

  async simulate(body: DevSimulatePricingBody): Promise<DevSimulatePricingResponse> {
    const area = await this.resolveArea(body.serviceArea);
    const at = new Date(body.at);
    // Для произвольного момента `at` идём напрямую в PostgreSQL (проверяем будущие/прошлые версии тарифов)
    const bundle = await loadPricingBundleAt(this.deps, { id: area.id, code: area.properties.code }, at, {
      useCache: false,
    });

    const eta = resolveEtaFactor(bundle.timeFactors, at, area.properties.timezone);
    const surcharges = matchZoneSurcharges(bundle.zoneSurcharges, body.pickup, body.dropoff);

    let etaS = Math.round(body.durationS * eta.etaFactor);
    const options = bundle.tariffs.map((tariff) => {
      const calc = calculateFare({
        tariff,
        distanceM: body.distanceM,
        durationS: body.durationS,
        etaFactor: eta.etaFactor,
        zoneSurcharges: surcharges,
        dropoffOutsideServiceArea: body.dropoffOutsideServiceArea,
      });
      etaS = calc.etaS;
      return {
        vehicleClass: tariff.vehicleClass,
        title: tariff.title,
        tariffId: tariff.id,
        tariffVersion: tariff.version,
        priceMinor: calc.priceMinor,
        currency: tariff.currency,
        breakdown: calc.breakdown,
      };
    });

    return {
      at: at.toISOString(),
      timezone: area.properties.timezone,
      localTime: eta.localTime,
      localWeekday: eta.localWeekday,
      etaFactor: eta.etaFactor,
      etaLabel: eta.label,
      etaS,
      options,
    };
  }
}
