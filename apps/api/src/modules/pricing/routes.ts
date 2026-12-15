import {
  CreateQuotesBody,
  CreateQuotesResponse,
  PublicTariffList,
  QuoteIdParams,
  QuoteStatusResponse,
  TariffsQuery,
} from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import type { App } from "../../platform/http";
import { createRequireUser, getAuthUser } from "../identity";
import type { PricingService } from "./quotes.service";

export function registerPricingRoutes(app: App, deps: AppDeps, pricing: PricingService): void {
  const requireUser = createRequireUser(deps);

  app.get(
    "/api/v1/pricing/tariffs",
    {
      schema: {
        tags: ["pricing"],
        summary: "Публичная карточка активных тарифов и зон доплат города",
        querystring: TariffsQuery,
        response: { 200: PublicTariffList },
      },
    },
    async (request) => pricing.getPublicTariffs(request.query.serviceArea),
  );

  app.post(
    "/api/v1/pricing/quotes",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["pricing"],
        summary: "Рассчитать и зафиксировать предложения цены (quotes) по всем классам машин на 5 минут",
        body: CreateQuotesBody,
        response: { 200: CreateQuotesResponse },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return pricing.createQuotes(user.id, request.body);
    },
  );

  app.get(
    "/api/v1/pricing/quotes/:id",
    {
      preHandler: [requireUser],
      schema: {
        tags: ["pricing"],
        summary: "Проверить статус quote (active / expired / consumed; чужой → 404)",
        params: QuoteIdParams,
        response: { 200: QuoteStatusResponse },
      },
    },
    async (request) => {
      const user = getAuthUser(request);
      return pricing.getQuoteStatus(user.id, request.params.id);
    },
  );
}
