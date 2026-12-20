import type {
  AddCardBody,
  DriverBalanceResponse,
  FareLineDto,
  FinalFareResponse,
  FinanceInvariantsResponse,
  OrderDto,
  PaymentMethodDto,
  PaymentStatus,
  PayoutDto,
  PromoValidateResponse,
  RatingBody,
  RatingDto,
  ReceiptResponse,
  RefundBody,
  RefundDto,
  TipResponse,
  TrialBalanceResponse,
} from "@taxi/contracts";
import type { AppDeps } from "../../deps";
import type { Sql } from "../../platform/db";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";
import type { AuthUser } from "../identity";
import type { OrderService } from "../orders";
import type { RealtimeService } from "../realtime";
import {
  computeBayesianRating,
  computeCommissionSplit,
  computePromoDiscount,
  DEFAULT_COMMISSION_RATE_BP,
  finalizeFare,
} from "./final-fare";
import { LedgerService } from "./ledger.service";
import { canPaymentTransitionForward, simulateMockCardCapture, verifyMockPspWebhook } from "./mock-psp";

const DRIVER_DEBT_BLOCK_LIMIT_MINOR = 20_000_000n; // 200 000 сум долга по комиссии → блокировка выхода на линию
const RATING_WINDOW_DAYS = 7;

/**
 * Сервис финансов, платежей, чеков, промокодов и рейтингов (Фаза 10):
 * - детерминированный расчёт финальной цены в BigInt тийинах (`payments.fares`);
 * - сквозная нумерация чеков без дыр через блокируемый счётчик `payments.receipt_counters`;
 * - все движения денег строго через `LedgerService` (двойная запись, SUM = 0);
 * - обработка HMAC-подписанных вебхуков Mock PSP с защитой от replay, дублей и перестановки;
 * - гонкоустойчивое погашение промокодов (`WHERE used_count < max_uses_total`);
 * - взаимные оценки с байесовским средним и автоматической блокировкой пары при ≤ 2 звёздах.
 */
export class PaymentsService {
  readonly ledger: LedgerService;
  private readonly webhookSecret: string;

  constructor(
    private readonly deps: Pick<AppDeps, "config" | "sql" | "redis" | "clock" | "log">,
    private readonly orders: OrderService,
    private readonly realtime: RealtimeService,
  ) {
    this.ledger = new LedgerService(deps.sql);
    this.webhookSecret = `${deps.config.auth.pepper}:mock-psp-webhook`;

    // При завершении заказа считаем финальную цену, фиксируем платёж/проводку и выдаём чек
    this.orders.onOrderCompleted(async (order) => {
      await this.settleCompletedOrder(order);
    });
  }

  getWebhookSecretForTest(): string {
    return this.webhookSecret;
  }

  // --- Способы оплаты (токенизация, без хранения PAN) ---

  async listPaymentMethods(userId: string): Promise<PaymentMethodDto[]> {
    const rows = await this.deps.sql<
      Array<{
        id: string;
        brand: string;
        last4: string;
        expMonth: number;
        expYear: number;
        isDefault: boolean;
      }>
    >`
      select id, brand, last4, exp_month as "expMonth", exp_year as "expYear", is_default as "isDefault"
      from payments.payment_methods
      where user_id = ${userId}::uuid and deleted_at is null
      order by is_default desc, created_at desc
    `;
    return rows.map((r) => ({ ...r, last4: r.last4.trim() }));
  }

  async addPaymentMethod(userId: string, body: AddCardBody): Promise<PaymentMethodDto> {
    const now = this.deps.clock.now();
    const id = newId();
    const pspId = `pm_mock_${id.slice(0, 12)}`;

    const created = await this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;
      const existing = await q<Array<{ id: string }>>`
        select id from payments.payment_methods
        where user_id = ${userId}::uuid and deleted_at is null
        limit 1
      `;
      const isDefault = existing.length === 0;
      await q`
        insert into payments.payment_methods (
          id, user_id, psp_payment_method_id, brand, last4, exp_month, exp_year, is_default, created_at
        )
        values (
          ${id}::uuid, ${userId}::uuid, ${pspId}, ${body.brand}, ${body.last4},
          ${body.expMonth}, ${body.expYear}, ${isDefault}, ${now}
        )
      `;
      return {
        id,
        brand: body.brand,
        last4: body.last4,
        expMonth: body.expMonth,
        expYear: body.expYear,
        isDefault,
      };
    });

    return created;
  }

  async deletePaymentMethod(userId: string, methodId: string): Promise<void> {
    const now = this.deps.clock.now();
    const rows = await this.deps.sql<Array<{ id: string }>>`
      update payments.payment_methods
      set deleted_at = ${now}, is_default = false
      where id = ${methodId}::uuid and user_id = ${userId}::uuid and deleted_at is null
      returning id
    `;
    if (rows.length === 0) throw new DomainError("NOT_FOUND", "Способ оплаты не найден", 404);
  }

  // --- Финальная цена, списание/проводка и сквозной чек без дыр ---

  async settleCompletedOrder(order: OrderDto): Promise<{ fare: FinalFareResponse; receipt: ReceiptResponse }> {
    const now = this.deps.clock.now();
    const currency = order.currency.trim();

    // 1. Читаем факты поездки из orders.orders и возможно применённый промокод
    const [facts] = await this.deps.sql<
      Array<{
        waitingPaidS: number | null;
        actualDistanceM: number | null;
        routeDistanceM: number;
        completedFarFromDropoff: boolean;
        completeReason: string | null;
        priceMinor: string;
      }>
    >`
      select
        waiting_paid_s as "waitingPaidS",
        actual_distance_m as "actualDistanceM",
        route_distance_m as "routeDistanceM",
        completed_far_from_dropoff as "completedFarFromDropoff",
        complete_reason as "completeReason",
        price_minor::text as "priceMinor"
      from orders.orders
      where id = ${order.id}::uuid
    `;

    const [promoRed] = await this.deps.sql<Array<{ id: string; discountMinor: string }>>`
      select id, discount_minor::text as "discountMinor"
      from pricing.promo_redemptions
      where order_id = ${order.id}::uuid and status in ('reserved', 'used')
      limit 1
    `;

    const promoDiscountMinor = promoRed ? BigInt(promoRed.discountMinor) : 0n;
    const upfrontMinor = BigInt(facts?.priceMinor ?? String(order.priceMinor));

    const computed = finalizeFare({
      upfrontMinor,
      waitingPaidS: facts?.waitingPaidS ?? 0,
      plannedDistanceM: facts?.routeDistanceM ?? order.route.distanceM,
      actualDistanceM: facts?.actualDistanceM ?? null,
      completedFarFromDropoff: facts?.completedFarFromDropoff ?? false,
      completeReason: facts?.completeReason ?? null,
      promoDiscountMinor,
    });

    // Сохраняем финальную цену (идемпотентно по order_id)
    await this.deps.sql`
      insert into payments.fares (order_id, upfront_minor, final_minor, currency, lines, policy_version, flags, computed_at)
      values (
        ${order.id}::uuid,
        ${computed.upfrontMinor.toString()}::bigint,
        ${computed.finalMinor.toString()}::bigint,
        ${currency},
        ${this.deps.sql.json(computed.lines as never)},
        ${computed.policyVersion},
        ${computed.flags}::text[],
        ${now}
      )
      on conflict (order_id) do nothing
    `;

    if (promoRed) {
      await this.deps.sql`
        update pricing.promo_redemptions set status = 'used' where id = ${promoRed.id}::uuid
      `;
    }

    const grossForCommission = computed.finalMinor + promoDiscountMinor;
    const { commissionMinor, driverMinor } = computeCommissionSplit(grossForCommission, DEFAULT_COMMISSION_RATE_BP);

    // 2. Создаём/фиксируем платёж и сбалансированную проводку в ledger
    const [existingPayment] = await this.deps.sql<
      Array<{ id: string; status: string; method: string; paymentMethodId: string | null }>
    >`
      select id, status, method, payment_method_id as "paymentMethodId"
      from payments.payments
      where order_id = ${order.id}::uuid and kind = 'ride'
      limit 1
    `;

    const paymentId = existingPayment?.id ?? newId();
    let paymentStatus: PaymentStatus = (existingPayment?.status as PaymentStatus) ?? "captured";
    let cardLast4: string | null = null;

    if (!existingPayment) {
      if (order.paymentMethod === "card") {
        const methods = await this.listPaymentMethods(order.passengerId);
        const defCard = methods[0] ?? null;
        cardLast4 = defCard?.last4 ?? "1111";
        const cap = simulateMockCardCapture(cardLast4);
        paymentStatus = cap.ok ? "captured" : "capture_failed";

        await this.deps.sql`
          insert into payments.payments (
            id, order_id, user_id, kind, method, payment_method_id, psp_intent_id, status,
            amount_authorized_minor, amount_captured_minor, currency, failure_code, created_at, updated_at
          )
          values (
            ${paymentId}::uuid, ${order.id}::uuid, ${order.passengerId}::uuid, 'ride', 'card',
            ${defCard?.id ?? null}::uuid, ${`pi_mock_${paymentId.slice(0, 12)}`}, ${paymentStatus},
            ${computed.finalMinor.toString()}::bigint,
            ${(cap.ok ? computed.finalMinor : 0n).toString()}::bigint,
            ${currency}, ${cap.failureCode}, ${now}, ${now}
          )
        `;

        if (order.driverId && grossForCommission > 0n) {
          // Списание прошло → psp_clearing; не прошло → passenger_debt (водитель получает заработок в любом случае!)
          const debitAccount = cap.ok
            ? {
                code: `psp_clearing:${currency}`,
                type: "asset" as const,
                ownerType: "platform" as const,
                ownerId: null,
              }
            : {
                code: `passenger_debt:${order.passengerId}:${currency}`,
                type: "asset" as const,
                ownerType: "passenger" as const,
                ownerId: order.passengerId,
              };

          await this.ledger.postEntry({
            kind: "ride_capture",
            idempotencyKey: `capture:${order.id}`,
            orderId: order.id,
            paymentId,
            description: cap.ok
              ? `Оплата картой заказа ${order.id}`
              : `Долг пассажира (сбой списания) заказа ${order.id}`,
            now,
            postings: [
              {
                accountCode: debitAccount.code,
                accountType: debitAccount.type,
                ownerType: debitAccount.ownerType,
                ownerId: debitAccount.ownerId,
                amountMinor: computed.finalMinor,
                currency,
              },
              ...(promoDiscountMinor > 0n
                ? [
                    {
                      accountCode: `promo_expense:${currency}`,
                      accountType: "expense" as const,
                      ownerType: "platform" as const,
                      ownerId: null,
                      amountMinor: promoDiscountMinor,
                      currency,
                    },
                  ]
                : []),
              {
                accountCode: `driver_balance:${order.driverId}:${currency}`,
                accountType: "liability",
                ownerType: "driver",
                ownerId: order.driverId,
                amountMinor: -driverMinor,
                currency,
              },
              {
                accountCode: `platform_commission:${currency}`,
                accountType: "revenue",
                ownerType: "platform",
                ownerId: null,
                amountMinor: -commissionMinor,
                currency,
              },
            ],
          });
        }
      } else {
        // Наличные: платёж создаётся в статусе authorized (ожидает подтверждения водителя)
        paymentStatus = "authorized";
        await this.deps.sql`
          insert into payments.payments (
            id, order_id, user_id, kind, method, status,
            amount_authorized_minor, amount_captured_minor, currency, created_at, updated_at
          )
          values (
            ${paymentId}::uuid, ${order.id}::uuid, ${order.passengerId}::uuid, 'ride', 'cash', 'authorized',
            ${computed.finalMinor.toString()}::bigint, 0, ${currency}, ${now}, ${now}
          )
        `;
      }
    }

    // 3. Выдаём чек со сквозной нумерацией без дыр (`payments.receipt_counters`)
    const receipt = await this.issueReceiptIdempotent({
      orderId: order.id,
      lines: computed.lines,
      totalMinor: computed.finalMinor,
      currency,
      paymentSummary: {
        method: order.paymentMethod,
        status: paymentStatus,
        ...(cardLast4 ? { cardLast4 } : {}),
      },
      now,
    });

    const fareDto = await this.getOrderFareInternal(order.id);
    await this.realtime.publishToUser("passenger", order.passengerId, "fare.finalized", {
      orderId: order.id,
      finalMinor: fareDto.finalMinor,
      currency: fareDto.currency,
    });
    if (order.driverId) {
      await this.realtime.publishToUser("driver", order.driverId, "fare.finalized", {
        orderId: order.id,
        finalMinor: fareDto.finalMinor,
        currency: fareDto.currency,
      });
    }

    return { fare: fareDto, receipt };
  }

  /** Сквозная нумерация чеков без дыр: UPDATE счётчика в той же транзакции, что и INSERT чека (§10.1-J). */
  private async issueReceiptIdempotent(input: {
    orderId: string;
    lines: FareLineDto[];
    totalMinor: bigint;
    currency: string;
    paymentSummary: { method: "card" | "cash"; status: string; cardLast4?: string };
    now: Date;
  }): Promise<ReceiptResponse> {
    return this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;
      const existing = await q<
        Array<{
          id: string;
          orderId: string;
          number: string;
          totalMinor: string;
          currency: string;
          lines: unknown;
          paymentSummary: unknown;
          createdAt: Date;
        }>
      >`
        select id, order_id as "orderId", number, total_minor::text as "totalMinor",
               currency, lines, payment_summary as "paymentSummary", created_at as "createdAt"
        from payments.receipts
        where order_id = ${input.orderId}::uuid
        limit 1
      `;
      if (existing[0]) {
        const r = existing[0];
        return {
          id: r.id,
          orderId: r.orderId,
          number: r.number,
          totalMinor: Number(r.totalMinor),
          currency: r.currency.trim(),
          lines: r.lines as FareLineDto[],
          paymentSummary: r.paymentSummary as ReceiptResponse["paymentSummary"],
          createdAt: r.createdAt.toISOString(),
        };
      }

      const year = input.now.getUTCFullYear();
      await q`
        insert into payments.receipt_counters (year, last_seq) values (${year}, 0)
        on conflict (year) do nothing
      `;
      const [counter] = await q<Array<{ lastSeq: number }>>`
        update payments.receipt_counters
        set last_seq = last_seq + 1
        where year = ${year}
        returning last_seq as "lastSeq"
      `;
      const seq = counter?.lastSeq ?? 1;
      const number = `${year}-${String(seq).padStart(6, "0")}`;
      const id = newId();

      await q`
        insert into payments.receipts (id, order_id, number, year, seq, lines, total_minor, currency, payment_summary, created_at)
        values (
          ${id}::uuid, ${input.orderId}::uuid, ${number}, ${year}, ${seq},
          ${q.json(input.lines as never)}, ${input.totalMinor.toString()}::bigint,
          ${input.currency}, ${q.json(input.paymentSummary as never)}, ${input.now}
        )
      `;

      return {
        id,
        orderId: input.orderId,
        number,
        totalMinor: Number(input.totalMinor),
        currency: input.currency,
        lines: input.lines,
        paymentSummary: input.paymentSummary,
        createdAt: input.now.toISOString(),
      };
    });
  }

  private async getOrderFareInternal(orderId: string): Promise<FinalFareResponse> {
    const rows = await this.deps.sql<
      Array<{
        orderId: string;
        upfrontMinor: string;
        finalMinor: string;
        currency: string;
        lines: unknown;
        policyVersion: number;
        flags: string[] | null;
        computedAt: Date;
      }>
    >`
      select
        order_id as "orderId", upfront_minor::text as "upfrontMinor", final_minor::text as "finalMinor",
        currency, lines, policy_version as "policyVersion", flags, computed_at as "computedAt"
      from payments.fares
      where order_id = ${orderId}::uuid
    `;
    const r = rows[0];
    if (!r) throw new DomainError("NOT_FOUND", "Финальная цена ещё не рассчитана", 404);
    return {
      orderId: r.orderId,
      upfrontMinor: Number(r.upfrontMinor),
      finalMinor: Number(r.finalMinor),
      currency: r.currency.trim(),
      policyVersion: r.policyVersion,
      lines: r.lines as FareLineDto[],
      flags: r.flags ?? [],
      computedAt: r.computedAt.toISOString(),
    };
  }

  async getOrderFare(actor: AuthUser, orderId: string): Promise<FinalFareResponse> {
    await this.orders.getOrderForActor(actor, orderId);
    return this.getOrderFareInternal(orderId);
  }

  async getOrderReceipt(actor: AuthUser, orderId: string): Promise<ReceiptResponse> {
    await this.orders.getOrderForActor(actor, orderId);
    const rows = await this.deps.sql<
      Array<{
        id: string;
        orderId: string;
        number: string;
        totalMinor: string;
        currency: string;
        lines: unknown;
        paymentSummary: unknown;
        createdAt: Date;
      }>
    >`
      select id, order_id as "orderId", number, total_minor::text as "totalMinor",
             currency, lines, payment_summary as "paymentSummary", created_at as "createdAt"
      from payments.receipts
      where order_id = ${orderId}::uuid
    `;
    const r = rows[0];
    if (!r) throw new DomainError("NOT_FOUND", "Чек ещё не сформирован", 404);
    return {
      id: r.id,
      orderId: r.orderId,
      number: r.number,
      totalMinor: Number(r.totalMinor),
      currency: r.currency.trim(),
      lines: r.lines as FareLineDto[],
      paymentSummary: r.paymentSummary as ReceiptResponse["paymentSummary"],
      createdAt: r.createdAt.toISOString(),
    };
  }

  // --- Подтверждение наличных водителем ---

  async confirmCashCollected(actor: AuthUser, orderId: string, collected: boolean): Promise<{ status: string }> {
    const order = await this.orders.getOrderForActor(actor, orderId);
    if (order.driverId !== actor.id || order.paymentMethod !== "cash" || order.status !== "completed") {
      throw new DomainError(
        "INVALID_STATE_TRANSITION",
        "Подтвердить наличные можно только по завершённому наличному заказу",
        409,
      );
    }

    const fare = await this.getOrderFareInternal(orderId);
    const now = this.deps.clock.now();
    const currency = fare.currency;
    const totalMinor = BigInt(fare.finalMinor);
    const { commissionMinor, driverMinor } = computeCommissionSplit(totalMinor, DEFAULT_COMMISSION_RATE_BP);

    if (collected) {
      await this.deps.sql`
        update payments.payments
        set status = 'captured', amount_captured_minor = ${totalMinor.toString()}::bigint, updated_at = ${now}, version = version + 1
        where order_id = ${orderId}::uuid and kind = 'ride'
      `;
      if (commissionMinor > 0n) {
        // Водитель получил наличные на руки → должен платформе комиссию (дебет driver_balance, кредит platform_commission)
        await this.ledger.postEntry({
          kind: "ride_cash",
          idempotencyKey: `cash:${orderId}`,
          orderId,
          description: `Комиссия за наличную поездку ${orderId}`,
          now,
          postings: [
            {
              accountCode: `driver_balance:${actor.id}:${currency}`,
              accountType: "liability",
              ownerType: "driver",
              ownerId: actor.id,
              amountMinor: commissionMinor,
              currency,
            },
            {
              accountCode: `platform_commission:${currency}`,
              accountType: "revenue",
              ownerType: "platform",
              ownerId: null,
              amountMinor: -commissionMinor,
              currency,
            },
          ],
        });
      }
      return { status: "captured" };
    }

    // Пассажир не заплатил наличные → долг пассажира, водитель получает долю от платформы
    await this.deps.sql`
      update payments.payments
      set status = 'capture_failed', failure_code = 'CASH_UNPAID', updated_at = ${now}, version = version + 1
      where order_id = ${orderId}::uuid and kind = 'ride'
    `;
    if (totalMinor > 0n) {
      await this.ledger.postEntry({
        kind: "ride_cash",
        idempotencyKey: `cash-unpaid:${orderId}`,
        orderId,
        description: `Неоплата наличных по заказу ${orderId}`,
        now,
        postings: [
          {
            accountCode: `passenger_debt:${order.passengerId}:${currency}`,
            accountType: "asset",
            ownerType: "passenger",
            ownerId: order.passengerId,
            amountMinor: totalMinor,
            currency,
          },
          {
            accountCode: `driver_balance:${actor.id}:${currency}`,
            accountType: "liability",
            ownerType: "driver",
            ownerId: actor.id,
            amountMinor: -driverMinor,
            currency,
          },
          {
            accountCode: `platform_commission:${currency}`,
            accountType: "revenue",
            ownerType: "platform",
            ownerId: null,
            amountMinor: -commissionMinor,
            currency,
          },
        ],
      });
    }
    return { status: "capture_failed" };
  }

  // --- Чаевые (100% водителю, идемпотентно) ---

  async createTip(
    actor: AuthUser,
    orderId: string,
    amountMinor: number,
    idempotencyKey?: string,
  ): Promise<TipResponse> {
    const order = await this.orders.getOrderForActor(actor, orderId);
    if (order.passengerId !== actor.id || order.status !== "completed" || !order.driverId) {
      throw new DomainError("INVALID_STATE_TRANSITION", "Чаевые доступны только после завершения поездки", 409);
    }

    const key = idempotencyKey || `tip:${orderId}:${actor.id}`;
    const existing = await this.deps.sql<
      Array<{ id: string; amountCapturedMinor: string; currency: string; status: string }>
    >`
      select id, amount_captured_minor::text as "amountCapturedMinor", currency, status
      from payments.payments
      where psp_intent_id = ${`pi_tip_${key}`}
      limit 1
    `;
    if (existing[0]) {
      return {
        paymentId: existing[0].id,
        orderId,
        amountMinor: Number(existing[0].amountCapturedMinor),
        currency: existing[0].currency.trim(),
        status: existing[0].status as PaymentStatus,
      };
    }

    const now = this.deps.clock.now();
    const paymentId = newId();
    const amt = BigInt(amountMinor);
    const currency = order.currency.trim();

    await this.deps.sql`
      insert into payments.payments (
        id, order_id, user_id, kind, method, psp_intent_id, status,
        amount_authorized_minor, amount_captured_minor, currency, created_at, updated_at
      )
      values (
        ${paymentId}::uuid, ${orderId}::uuid, ${actor.id}::uuid, 'tip', 'card', ${`pi_tip_${key}`},
        'captured', ${amt.toString()}::bigint, ${amt.toString()}::bigint, ${currency}, ${now}, ${now}
      )
    `;

    await this.ledger.postEntry({
      kind: "tip",
      idempotencyKey: `tip:${key}`,
      orderId,
      paymentId,
      description: `Чаевые водителю по заказу ${orderId}`,
      now,
      postings: [
        {
          accountCode: `psp_clearing:${currency}`,
          accountType: "asset",
          ownerType: "platform",
          ownerId: null,
          amountMinor: amt,
          currency,
        },
        {
          accountCode: `driver_balance:${order.driverId}:${currency}`,
          accountType: "liability",
          ownerType: "driver",
          ownerId: order.driverId,
          amountMinor: -amt,
          currency,
        },
      ],
    });

    await this.realtime.publishToUser("driver", order.driverId, "driver.balance.changed", {
      amountMinor,
      reason: "tip",
      orderId,
    });

    return { paymentId, orderId, amountMinor, currency, status: "captured" };
  }

  // --- Баланс и выплаты водителя ---

  async getDriverBalance(driverId: string, currency = "UZS"): Promise<DriverBalanceResponse> {
    const raw = await this.ledger.getAccountBalanceMinor(`driver_balance:${driverId}:${currency}`);
    // У обязательства `driver_balance` кредитовый (отрицательный) остаток = платформа должна водителю
    const availableToPayoutMinor = -raw;
    const canGoOnline = raw <= DRIVER_DEBT_BLOCK_LIMIT_MINOR;

    const [agg] = await this.deps.sql<Array<{ count: number; windowAvg: string; bayesAvg: string }>>`
      select count, window_avg::text as "windowAvg", bayes_avg::text as "bayesAvg"
      from identity.rating_aggregates
      where user_id = ${driverId}::uuid and role = 'driver'
    `;

    return {
      driverId,
      currency,
      availableToPayoutMinor: Number(availableToPayoutMinor),
      rawLedgerBalanceMinor: Number(raw),
      canGoOnline,
      rating: {
        count: agg?.count ?? 0,
        windowAvg: agg ? Number(agg.windowAvg) : 5.0,
        bayesAvg: agg ? Number(agg.bayesAvg) : 4.7,
      },
    };
  }

  async createDriverPayout(
    driverId: string,
    amountMinor: number,
    idempotencyKey: string,
    currency = "UZS",
  ): Promise<PayoutDto> {
    const existing = await this.deps.sql<
      Array<{
        id: string;
        driverId: string;
        amountMinor: string;
        currency: string;
        status: string;
        createdAt: Date;
        completedAt: Date | null;
      }>
    >`
      select id, driver_id as "driverId", amount_minor::text as "amountMinor", currency, status, created_at as "createdAt", completed_at as "completedAt"
      from payments.payouts
      where idempotency_key = ${idempotencyKey}
      limit 1
    `;
    if (existing[0]) {
      const r = existing[0];
      return {
        id: r.id,
        driverId: r.driverId,
        amountMinor: Number(r.amountMinor),
        currency: r.currency.trim(),
        status: r.status as PayoutDto["status"],
        createdAt: r.createdAt.toISOString(),
        completedAt: r.completedAt ? r.completedAt.toISOString() : null,
      };
    }

    const bal = await this.getDriverBalance(driverId, currency);
    if (bal.availableToPayoutMinor < amountMinor) {
      throw new DomainError("INSUFFICIENT_BALANCE", "Недостаточно средств на балансе водителя для выплаты", 409, {
        availableMinor: bal.availableToPayoutMinor,
      });
    }

    const now = this.deps.clock.now();
    const payoutId = newId();
    const amt = BigInt(amountMinor);

    const { entryId } = await this.ledger.postEntry({
      kind: "payout",
      idempotencyKey: `payout:${idempotencyKey}`,
      description: `Выплата водителю ${driverId}`,
      now,
      postings: [
        {
          accountCode: `driver_balance:${driverId}:${currency}`,
          accountType: "liability",
          ownerType: "driver",
          ownerId: driverId,
          amountMinor: amt, // уменьшаем обязательство перед водителем
          currency,
        },
        {
          accountCode: `psp_clearing:${currency}`,
          accountType: "asset",
          ownerType: "platform",
          ownerId: null,
          amountMinor: -amt,
          currency,
        },
      ],
    });

    await this.deps.sql`
      insert into payments.payouts (id, driver_id, amount_minor, currency, status, idempotency_key, psp_payout_id, ledger_entry_id, created_at, completed_at)
      values (${payoutId}::uuid, ${driverId}::uuid, ${amt.toString()}::bigint, ${currency}, 'completed', ${idempotencyKey}, ${`po_mock_${payoutId.slice(0, 10)}`}, ${entryId}::uuid, ${now}, ${now})
    `;

    return {
      id: payoutId,
      driverId,
      amountMinor,
      currency,
      status: "completed",
      createdAt: now.toISOString(),
      completedAt: now.toISOString(),
    };
  }

  // --- Возвраты (Admin Refund со сторнирующими проводками) ---

  async createAdminRefund(admin: AuthUser, orderId: string, body: RefundBody): Promise<RefundDto> {
    const order = await this.orders.getOrderById(orderId);
    if (!order) throw new DomainError("NOT_FOUND", "Заказ не найден", 404);

    const [pay] = await this.deps.sql<
      Array<{
        id: string;
        amountCapturedMinor: string;
        amountRefundedMinor: string;
        currency: string;
      }>
    >`
      select id, amount_captured_minor::text as "amountCapturedMinor",
             amount_refunded_minor::text as "amountRefundedMinor", currency
      from payments.payments
      where order_id = ${orderId}::uuid and kind = 'ride' and status in ('captured', 'partially_refunded')
      limit 1
    `;
    if (!pay) throw new DomainError("INVALID_STATE_TRANSITION", "Нет списанного платежа для возврата", 409);

    const captured = BigInt(pay.amountCapturedMinor);
    const alreadyRefunded = BigInt(pay.amountRefundedMinor);
    const reqAmt = BigInt(body.amountMinor);
    if (alreadyRefunded + reqAmt > captured) {
      throw new DomainError("REFUND_EXCEEDS_CAPTURED", "Сумма возврата превышает списанную сумму", 422);
    }

    const now = this.deps.clock.now();
    const refundId = newId();
    const currency = pay.currency.trim();
    const nextRefunded = alreadyRefunded + reqAmt;
    const nextStatus: PaymentStatus = nextRefunded === captured ? "refunded" : "partially_refunded";

    await this.deps.sql`
      update payments.payments
      set amount_refunded_minor = ${nextRefunded.toString()}::bigint, status = ${nextStatus}, updated_at = ${now}, version = version + 1
      where id = ${pay.id}::uuid
    `;

    await this.deps.sql`
      insert into payments.refunds (id, payment_id, order_id, psp_refund_id, amount_minor, reason, fault, status, created_by, created_at)
      values (${refundId}::uuid, ${pay.id}::uuid, ${orderId}::uuid, ${`re_mock_${refundId.slice(0, 10)}`}, ${reqAmt.toString()}::bigint, ${body.reason}, ${body.fault}, 'succeeded', ${`admin:${admin.id}`}, ${now})
    `;

    if (body.fault === "platform" || !order.driverId) {
      await this.ledger.postEntry({
        kind: "refund",
        idempotencyKey: `refund:${refundId}`,
        orderId,
        paymentId: pay.id,
        description: `Возврат за счёт платформы (${body.reason})`,
        createdBy: `admin:${admin.id}`,
        now,
        postings: [
          {
            accountCode: `refund_expense:${currency}`,
            accountType: "expense",
            ownerType: "platform",
            ownerId: null,
            amountMinor: reqAmt,
            currency,
          },
          {
            accountCode: `psp_clearing:${currency}`,
            accountType: "asset",
            ownerType: "platform",
            ownerId: null,
            amountMinor: -reqAmt,
            currency,
          },
        ],
      });
    } else {
      // Возврат по вине водителя: списываем долю с водителя и долю с комиссии платформы
      const { commissionMinor, driverMinor } = computeCommissionSplit(reqAmt, DEFAULT_COMMISSION_RATE_BP);
      await this.ledger.postEntry({
        kind: "refund",
        idempotencyKey: `refund:${refundId}`,
        orderId,
        paymentId: pay.id,
        description: `Возврат по вине водителя (${body.reason})`,
        createdBy: `admin:${admin.id}`,
        now,
        postings: [
          {
            accountCode: `driver_balance:${order.driverId}:${currency}`,
            accountType: "liability",
            ownerType: "driver",
            ownerId: order.driverId,
            amountMinor: driverMinor,
            currency,
          },
          {
            accountCode: `platform_commission:${currency}`,
            accountType: "revenue",
            ownerType: "platform",
            ownerId: null,
            amountMinor: commissionMinor,
            currency,
          },
          {
            accountCode: `psp_clearing:${currency}`,
            accountType: "asset",
            ownerType: "platform",
            ownerId: null,
            amountMinor: -reqAmt,
            currency,
          },
        ],
      });
    }

    return {
      id: refundId,
      paymentId: pay.id,
      orderId,
      amountMinor: body.amountMinor,
      fault: body.fault,
      reason: body.reason,
      status: "succeeded",
      createdAt: now.toISOString(),
    };
  }

  // --- Вебхуки Mock PSP (HMAC-SHA256 по сырому телу + дедупликация + монотонность) ---

  async handlePspWebhook(
    rawBody: Buffer,
    signatureHeader: string | undefined,
  ): Promise<{ received: boolean; duplicate: boolean; applied: boolean }> {
    const now = this.deps.clock.now();
    const check = verifyMockPspWebhook(rawBody, signatureHeader, this.webhookSecret, Math.floor(now.getTime() / 1000));
    if (!check.ok) {
      throw new DomainError("WEBHOOK_SIGNATURE_INVALID", `Неверная подпись вебхука (${check.reason})`, 400);
    }

    let parsed: {
      id?: string;
      type?: string;
      data?: { paymentIntentId?: string; status?: PaymentStatus; amountCapturedMinor?: number };
    };
    try {
      parsed = JSON.parse(rawBody.toString("utf8")) as typeof parsed;
    } catch {
      throw new DomainError("VALIDATION_FAILED", "Невалидный JSON в теле вебхука", 400);
    }

    if (!parsed.id || !parsed.type) {
      throw new DomainError("VALIDATION_FAILED", "В вебхуке отсутствуют id или type", 400);
    }

    // Дедупликация по первичному ключу `payments.psp_events.id`
    const ins = await this.deps.sql<Array<{ id: string }>>`
      insert into payments.psp_events (id, type, payload, received_at)
      values (${parsed.id}, ${parsed.type}, ${this.deps.sql.json(parsed as never)}, ${now})
      on conflict (id) do nothing
      returning id
    `;
    if (ins.length === 0) {
      return { received: true, duplicate: true, applied: false };
    }

    let applied = false;
    const intentId = parsed.data?.paymentIntentId;
    const nextStatus = parsed.data?.status;
    if (intentId && nextStatus) {
      const [pay] = await this.deps.sql<Array<{ id: string; status: string }>>`
        select id, status from payments.payments where psp_intent_id = ${intentId} limit 1
      `;
      if (pay && canPaymentTransitionForward(pay.status as PaymentStatus, nextStatus)) {
        await this.deps.sql`
          update payments.payments
          set
            status = ${nextStatus},
            amount_captured_minor = coalesce(${parsed.data?.amountCapturedMinor ?? null}::bigint, amount_captured_minor),
            updated_at = ${now},
            version = version + 1
          where id = ${pay.id}::uuid
        `;
        await this.deps.sql`
          insert into payments.payment_events (payment_id, from_status, to_status, source, meta, created_at)
          values (${pay.id}::uuid, ${pay.status}, ${nextStatus}, 'webhook', ${this.deps.sql.json({ eventId: parsed.id } as never)}, ${now})
        `;
        applied = true;
      }
    }

    await this.deps.sql`
      update payments.psp_events set processed_at = ${now} where id = ${parsed.id}
    `;
    return { received: true, duplicate: false, applied };
  }

  // --- Промокоды (с защитой от гонки последнего использования) ---

  async validatePromo(userId: string, codeRaw: string, fareMinor: number): Promise<PromoValidateResponse> {
    const code = codeRaw.trim().toUpperCase();
    const now = this.deps.clock.now();
    const [promo] = await this.deps.sql<
      Array<{
        id: string;
        code: string;
        kind: "fixed" | "percent";
        value: string;
        maxDiscountMinor: string | null;
        minFareMinor: string;
        validFrom: Date;
        validTo: Date;
        maxUsesTotal: number;
        usedCount: number;
        isActive: boolean;
      }>
    >`
      select
        id, code, kind, value::text as value, max_discount_minor::text as "maxDiscountMinor",
        min_fare_minor::text as "minFareMinor", valid_from as "validFrom", valid_to as "validTo",
        max_uses_total as "maxUsesTotal", used_count as "usedCount", is_active as "isActive"
      from pricing.promo_codes
      where upper(code) = ${code}
      limit 1
    `;

    if (!promo?.isActive) {
      return { valid: false, code, discountMinor: 0, payableMinor: fareMinor, reason: "NOT_FOUND" };
    }
    if (now < promo.validFrom || now > promo.validTo) {
      return { valid: false, code, discountMinor: 0, payableMinor: fareMinor, reason: "EXPIRED" };
    }
    if (promo.usedCount >= promo.maxUsesTotal) {
      return { valid: false, code, discountMinor: 0, payableMinor: fareMinor, reason: "EXHAUSTED" };
    }
    if (BigInt(fareMinor) < BigInt(promo.minFareMinor)) {
      return { valid: false, code, discountMinor: 0, payableMinor: fareMinor, reason: "MIN_FARE_NOT_MET" };
    }

    const alreadyUsed = await this.deps.sql<Array<{ id: string }>>`
      select id from pricing.promo_redemptions
      where promo_id = ${promo.id}::uuid and user_id = ${userId}::uuid and status in ('reserved', 'used')
      limit 1
    `;
    if (alreadyUsed.length > 0) {
      return { valid: false, code, discountMinor: 0, payableMinor: fareMinor, reason: "ALREADY_USED" };
    }

    const discount = computePromoDiscount(BigInt(fareMinor), {
      kind: promo.kind,
      value: BigInt(promo.value),
      maxDiscountMinor: promo.maxDiscountMinor ? BigInt(promo.maxDiscountMinor) : null,
    });

    return {
      valid: true,
      code: promo.code,
      discountMinor: Number(discount),
      payableMinor: Math.max(0, fareMinor - Number(discount)),
      reason: null,
    };
  }

  /**
   * Атомарное резервирование промокода с защитой от гонки «последнего использования» (§10.1-G):
   * `UPDATE pricing.promo_codes SET used_count = used_count + 1 WHERE id = $1 AND used_count < max_uses_total`.
   */
  async redeemPromoAtomic(
    userId: string,
    codeRaw: string,
    fareMinor: number,
    orderId?: string,
  ): Promise<{ redemptionId: string; code: string; discountMinor: number }> {
    const code = codeRaw.trim().toUpperCase();
    const now = this.deps.clock.now();

    return this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;
      const [promo] = await q<
        Array<{
          id: string;
          code: string;
          kind: "fixed" | "percent";
          value: string;
          maxDiscountMinor: string | null;
          minFareMinor: string;
        }>
      >`
        update pricing.promo_codes
        set used_count = used_count + 1
        where upper(code) = ${code}
          and is_active = true
          and valid_from <= ${now}
          and valid_to >= ${now}
          and used_count < max_uses_total
        returning id, code, kind, value::text as value,
                  max_discount_minor::text as "maxDiscountMinor",
                  min_fare_minor::text as "minFareMinor"
      `;

      if (!promo) {
        throw new DomainError("PROMO_EXHAUSTED", "Промокод недействителен или лимит использований исчерпан", 409);
      }

      if (BigInt(fareMinor) < BigInt(promo.minFareMinor)) {
        throw new DomainError("PROMO_MIN_FARE", "Сумма поездки ниже минимальной для этого промокода", 422);
      }

      const discount = computePromoDiscount(BigInt(fareMinor), {
        kind: promo.kind,
        value: BigInt(promo.value),
        maxDiscountMinor: promo.maxDiscountMinor ? BigInt(promo.maxDiscountMinor) : null,
      });

      const redemptionId = newId();
      try {
        await q`
          insert into pricing.promo_redemptions (id, promo_id, user_id, order_id, status, discount_minor, created_at)
          values (${redemptionId}::uuid, ${promo.id}::uuid, ${userId}::uuid, ${orderId ?? null}::uuid, 'reserved', ${discount.toString()}::bigint, ${now})
        `;
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr?.code === "23505") {
          throw new DomainError("PROMO_ALREADY_USED", "Вы уже использовали этот промокод", 409);
        }
        throw err;
      }

      return { redemptionId, code: promo.code, discountMinor: Number(discount) };
    });
  }

  // --- Взаимные оценки + байесовский рейтинг + dispatch.blocked_pairs ---

  async submitRating(actor: AuthUser, orderId: string, body: RatingBody): Promise<RatingDto> {
    const order = await this.orders.getOrderForActor(actor, orderId);
    if (order.status !== "completed" || !order.driverId) {
      throw new DomainError("INVALID_STATE_TRANSITION", "Оценить можно только завершённую поездку", 409);
    }

    const now = this.deps.clock.now();
    if (order.completedAt && now.getTime() - new Date(order.completedAt).getTime() > RATING_WINDOW_DAYS * 86_400_000) {
      throw new DomainError("RATING_WINDOW_EXPIRED", "Окно оценки (7 дней) истекло", 409);
    }

    const raterRole: "passenger" | "driver" = actor.id === order.driverId ? "driver" : "passenger";
    const rateeRole: "passenger" | "driver" = raterRole === "passenger" ? "driver" : "passenger";
    const rateeId = raterRole === "passenger" ? order.driverId : order.passengerId;

    try {
      await this.deps.sql`
        insert into orders.ratings (order_id, rater_role, rater_id, ratee_id, stars, tags, comment, created_at)
        values (${orderId}::uuid, ${raterRole}, ${actor.id}::uuid, ${rateeId}::uuid, ${body.stars}, ${body.tags}::text[], ${body.comment}, ${now})
      `;
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === "23505") {
        throw new DomainError("RATING_ALREADY_SUBMITTED", "Оценка для этой поездки уже выставлена", 409);
      }
      throw err;
    }

    // Пересчитываем байесовское среднее по скользящему окну последних 500 оценок
    const recent = await this.deps.sql<Array<{ stars: number }>>`
      select stars from orders.ratings
      where ratee_id = ${rateeId}::uuid and rater_role <> ${rateeRole}
      order by created_at desc
      limit 500
    `;
    const stats = computeBayesianRating(recent.map((r) => r.stars));

    await this.deps.sql`
      insert into identity.rating_aggregates (user_id, role, count, window_avg, bayes_avg, updated_at)
      values (${rateeId}::uuid, ${rateeRole}, ${stats.count}, ${stats.windowAvg}, ${stats.bayesAvg}, ${now})
      on conflict (user_id, role) do update set
        count = excluded.count,
        window_avg = excluded.window_avg,
        bayes_avg = excluded.bayes_avg,
        updated_at = excluded.updated_at
    `;

    // Оценка ≤ 2 → блокируем будущий матчинг этой пары пассажир–водитель
    let pairBlocked = false;
    if (body.stars <= 2) {
      await this.deps.sql`
        insert into dispatch.blocked_pairs (passenger_id, driver_id, reason, created_at)
        values (${order.passengerId}::uuid, ${order.driverId}::uuid, 'low_rating', ${now})
        on conflict do nothing
      `;
      pairBlocked = true;
    }

    await this.realtime.publishToUser(rateeRole, rateeId, "rating.received", {
      newAvg: stats.bayesAvg,
    });

    return {
      orderId,
      raterRole,
      stars: body.stars,
      tags: body.tags,
      comment: body.comment,
      createdAt: now.toISOString(),
      rateeNewBayesAvg: stats.bayesAvg,
      pairBlocked,
    };
  }

  // --- Оборотно-сальдовая ведомость и проверка финансовых инвариантов ---

  async getTrialBalance(): Promise<TrialBalanceResponse> {
    return this.ledger.getTrialBalance();
  }

  async checkFinanceInvariants(): Promise<FinanceInvariantsResponse> {
    const now = this.deps.clock.now();
    const violations: string[] = [];

    const tb = await this.ledger.getTrialBalance();
    if (!tb.balanced) {
      violations.push(`Оборотно-сальдовая ведомость не сходится: totalMinor=${tb.totalMinor}`);
    }

    const unbalancedEntries = await this.deps.sql<Array<{ entryId: string; s: string }>>`
      select entry_id as "entryId", sum(amount_minor)::text as s
      from ledger.postings
      group by entry_id
      having sum(amount_minor) <> 0
    `;
    for (const r of unbalancedEntries) {
      violations.push(`Несбалансированная проводка ${r.entryId}: сумма=${r.s}`);
    }

    const promoMismatch = await this.deps.sql<Array<{ code: string; usedCount: number; actual: string }>>`
      select
        p.code,
        p.used_count as "usedCount",
        count(r.id) filter (where r.status in ('reserved', 'used'))::text as actual
      from pricing.promo_codes p
      left join pricing.promo_redemptions r on r.promo_id = p.id
      group by p.id
      having p.used_count <> count(r.id) filter (where r.status in ('reserved', 'used'))
    `;
    for (const r of promoMismatch) {
      violations.push(
        `Рассогласование счётчика промокода ${r.code}: used_count=${r.usedCount}, redemptions=${r.actual}`,
      );
    }

    const missingReceipts = await this.deps.sql<Array<{ orderId: string }>>`
      select f.order_id as "orderId"
      from payments.fares f
      left join payments.receipts rc on rc.order_id = f.order_id
      where rc.id is null
    `;
    for (const r of missingReceipts) {
      violations.push(`У финализированного заказа ${r.orderId} отсутствует чек`);
    }

    return {
      ok: violations.length === 0,
      trialBalanceMinor: tb.totalMinor,
      violations,
      checkedAt: now.toISOString(),
    };
  }
}
