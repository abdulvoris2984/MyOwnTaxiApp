import type { AppDeps } from "../../deps";
import { DomainError } from "../../platform/errors";
import { newId } from "../../platform/ids";

export type RiskRule =
  | "gps_spoof_perfect_track"
  | "gps_teleport_burst"
  | "cancel_abuse"
  | "surge_manipulation"
  | "promo_multiaccount"
  | "collusion_pair";

const RULE_WEIGHTS: Record<RiskRule, number> = {
  gps_spoof_perfect_track: 45,
  gps_teleport_burst: 35,
  cancel_abuse: 30,
  surge_manipulation: 50,
  promo_multiaccount: 40,
  collusion_pair: 60,
};

const CASE_OPEN_THRESHOLD = 50;

export class SecurityService {
  constructor(private readonly deps: AppDeps) {}

  /** Append-only журнал действий администраторов (UPDATE/DELETE запрещены триггером БД). */
  async recordAdminAudit(input: {
    adminId: string | null;
    action: string;
    targetType: string;
    targetId: string;
    beforeState?: unknown;
    afterState?: unknown;
    reason?: string | null;
    ip?: string | null;
    traceId?: string | null;
  }): Promise<number> {
    const rows = await this.deps.sql<{ id: string }[]>`
      INSERT INTO ops.admin_audit (admin_id, action, target_type, target_id, before_state, after_state, reason, ip, trace_id, created_at)
      VALUES (
        ${input.adminId},
        ${input.action},
        ${input.targetType},
        ${input.targetId},
        ${input.beforeState === undefined ? null : this.deps.sql.json(input.beforeState as Record<string, never>)},
        ${input.afterState === undefined ? null : this.deps.sql.json(input.afterState as Record<string, never>)},
        ${input.reason ?? null},
        ${input.ip ?? null},
        ${input.traceId ?? null},
        ${this.deps.clock.now()}
      )
      RETURNING id::text
    `;
    return Number(rows[0]?.id ?? 0);
  }

  async listAdminAudit(limit = 30) {
    return this.deps.sql`
      SELECT id::text, admin_id, action, target_type, target_id, before_state, after_state, reason, ip, trace_id, created_at
      FROM ops.admin_audit
      ORDER BY id DESC
      LIMIT ${Math.max(1, Math.min(100, limit))}
    `;
  }

  /** Записать отпечаток устройства для графового поиска связанных аккаунтов (WITH RECURSIVE). */
  async registerDeviceFingerprint(userId: string, fingerprintHash: string): Promise<void> {
    const now = this.deps.clock.now();
    await this.deps.sql`
      INSERT INTO risk.device_fingerprints (user_id, fingerprint_hash, first_seen, last_seen)
      VALUES (${userId}, ${fingerprintHash}, ${now}, ${now})
      ON CONFLICT (user_id, fingerprint_hash) DO UPDATE SET last_seen = EXCLUDED.last_seen
    `;
  }

  /**
   * Графовый поиск связанных аккаунтов через рекурсивный CTE (WITH RECURSIVE)
   * по общим отпечаткам устройств (глубина до 4 переходов).
   */
  async findLinkedAccounts(userId: string): Promise<{ userId: string; depth: number; sharedDevices: number }[]> {
    const rows = await this.deps.sql<{ user_id: string; depth: number; shared_devices: string }[]>`
      WITH RECURSIVE cluster(user_id, depth, path) AS (
        SELECT ${userId}::uuid, 0, ARRAY[${userId}::uuid]
        UNION ALL
        SELECT df2.user_id, c.depth + 1, c.path || df2.user_id
        FROM cluster c
        JOIN risk.device_fingerprints df1 ON df1.user_id = c.user_id
        JOIN risk.device_fingerprints df2 ON df2.fingerprint_hash = df1.fingerprint_hash AND df2.user_id <> c.user_id
        WHERE c.depth < 4 AND NOT (df2.user_id = ANY(c.path))
      )
      SELECT
        cl.user_id::text,
        MIN(cl.depth) AS depth,
        COUNT(DISTINCT df.fingerprint_hash)::text AS shared_devices
      FROM cluster cl
      LEFT JOIN risk.device_fingerprints df ON df.user_id = cl.user_id
      GROUP BY cl.user_id
      ORDER BY depth ASC, cl.user_id ASC
    `;
    return rows.map((r) => ({
      userId: r.user_id,
      depth: Number(r.depth),
      sharedDevices: Number(r.shared_devices),
    }));
  }

  /** Записать сигнал антифрода; если суммарный риск за 24ч >= порога, открыть кейс для ручного разбора. */
  async recordFraudSignal(input: {
    subjectType: "user" | "driver" | "pair" | "device";
    subjectId: string;
    rule: RiskRule;
    weight?: number;
    details?: Record<string, unknown>;
  }): Promise<{ signalId: string; totalScore: number; caseId: string | null }> {
    const signalId = newId();
    const weight = input.weight ?? RULE_WEIGHTS[input.rule];
    const now = this.deps.clock.now();

    await this.deps.sql`
      INSERT INTO risk.signals (id, subject_type, subject_id, rule, weight, details, created_at)
      VALUES (
        ${signalId}, ${input.subjectType}, ${input.subjectId}, ${input.rule}, ${weight},
        ${this.deps.sql.json((input.details ?? {}) as Record<string, never>)}, ${now}
      )
    `;

    const since = new Date(now.getTime() - 24 * 3600 * 1000);
    const sumRows = await this.deps.sql<{ total: string }[]>`
      SELECT COALESCE(SUM(weight), 0)::text AS total
      FROM risk.signals
      WHERE subject_type = ${input.subjectType} AND subject_id = ${input.subjectId} AND created_at >= ${since}
    `;
    const totalScore = Math.round(Number(sumRows[0]?.total ?? 0) * 10) / 10;

    let caseId: string | null = null;
    if (totalScore >= CASE_OPEN_THRESHOLD) {
      const existing = await this.deps.sql<{ id: string }[]>`
        SELECT id FROM risk.cases
        WHERE subject_type = ${input.subjectType} AND subject_id = ${input.subjectId} AND status IN ('open', 'in_review')
        LIMIT 1
      `;
      if (existing[0]) {
        caseId = existing[0].id;
        await this.deps.sql`UPDATE risk.cases SET risk_score = ${totalScore} WHERE id = ${caseId}`;
      } else {
        caseId = newId();
        await this.deps.sql`
          INSERT INTO risk.cases (id, subject_type, subject_id, status, risk_score, created_at)
          VALUES (${caseId}, ${input.subjectType}, ${input.subjectId}, 'open', ${totalScore}, ${now})
        `;
      }
    }

    return { signalId, totalScore, caseId };
  }

  async listRiskCases(status?: "open" | "in_review" | "resolved") {
    if (status) {
      return this.deps.sql`
        SELECT id, subject_type, subject_id, status, risk_score, action_taken, verdict, notes, created_at, resolved_at
        FROM risk.cases WHERE status = ${status} ORDER BY created_at DESC LIMIT 50
      `;
    }
    return this.deps.sql`
      SELECT id, subject_type, subject_id, status, risk_score, action_taken, verdict, notes, created_at, resolved_at
      FROM risk.cases ORDER BY created_at DESC LIMIT 50
    `;
  }

  async resolveRiskCase(input: {
    caseId: string;
    adminId: string;
    verdict: "fraud" | "legit" | "unclear";
    actionTaken?: string;
    notes?: string;
    ip?: string | null;
    traceId?: string | null;
  }) {
    const now = this.deps.clock.now();
    const rows = await this.deps.sql<
      { id: string; status: string; subject_type: string; subject_id: string; verdict: string | null }[]
    >`
      SELECT id, status, subject_type, subject_id, verdict FROM risk.cases WHERE id = ${input.caseId}
    `;
    const before = rows[0];
    if (!before) throw new DomainError("NOT_FOUND", "Кейс антифрода не найден", 404);

    const updated = await this.deps.sql`
      UPDATE risk.cases
      SET status = 'resolved', verdict = ${input.verdict}, action_taken = ${input.actionTaken ?? null},
          assigned_to = ${input.adminId}, notes = ${input.notes ?? null}, resolved_at = ${now}
      WHERE id = ${input.caseId}
      RETURNING id, subject_type, subject_id, status, risk_score, action_taken, verdict, notes, resolved_at
    `;

    await this.recordAdminAudit({
      adminId: input.adminId,
      action: "risk.case.resolve",
      targetType: "risk_case",
      targetId: input.caseId,
      beforeState: before,
      afterState: updated[0],
      reason: input.notes ?? input.verdict,
      ip: input.ip ?? null,
      traceId: input.traceId ?? null,
    });

    return updated[0];
  }

  /** Экспорт своих персональных данных (152-ФЗ / GDPR Art. 15). */
  async requestDataExport(userId: string) {
    const now = this.deps.clock.now();
    const [users, orders, places] = await Promise.all([
      this.deps.sql`SELECT id, phone_e164, display_name, created_at FROM identity.users WHERE id = ${userId}`,
      this.deps.sql`
        SELECT id, status, vehicle_class, created_at, completed_at
        FROM orders.orders WHERE passenger_id = ${userId} ORDER BY created_at DESC LIMIT 50
      `,
      this.deps.sql`
        SELECT id, kind, label, title, created_at
        FROM geo.saved_places
        WHERE user_id = ${userId}
      `,
    ]);
    const payload = {
      exportedAt: now.toISOString(),
      profile: users[0] ?? null,
      recentOrders: orders,
      savedPlaces: places,
    };
    const id = newId();
    const expiresAt = new Date(now.getTime() + 24 * 3600 * 1000);
    await this.deps.sql`
      INSERT INTO privacy.data_exports (id, user_id, status, payload, expires_at, created_at)
      VALUES (${id}, ${userId}, 'ready', ${this.deps.sql.json(payload as unknown as Record<string, never>)}, ${expiresAt}, ${now})
    `;
    return { exportId: id, status: "ready", expiresAt: expiresAt.toISOString(), payload };
  }

  async listDataExports(userId: string) {
    return this.deps.sql`
      SELECT id, status, expires_at, created_at FROM privacy.data_exports
      WHERE user_id = ${userId} ORDER BY created_at DESC LIMIT 10
    `;
  }

  /** Запрос на удаление аккаунта с 7-дневным периодом отмены (запрещено при активном заказе). */
  async requestAccountDeletion(userId: string) {
    const active = await this.deps.sql<{ id: string }[]>`
      SELECT id FROM orders.orders
      WHERE (passenger_id = ${userId} OR driver_id = ${userId})
        AND status IN ('searching', 'assigned', 'arrived', 'in_progress')
      LIMIT 1
    `;
    if (active.length > 0) {
      throw new DomainError("ACTIVE_ORDER_EXISTS", "Нельзя удалить аккаунт при наличии активного заказа", 409);
    }
    const now = this.deps.clock.now();
    const scheduledFor = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    await this.deps.sql`
      INSERT INTO privacy.deletion_requests (user_id, requested_at, scheduled_for, status)
      VALUES (${userId}, ${now}, ${scheduledFor}, 'pending')
      ON CONFLICT (user_id) DO UPDATE
      SET requested_at = EXCLUDED.requested_at, scheduled_for = EXCLUDED.scheduled_for, status = 'pending', completed_at = NULL
    `;
    return { userId, status: "pending", scheduledFor: scheduledFor.toISOString() };
  }

  async cancelAccountDeletion(userId: string) {
    const rows = await this.deps.sql<{ user_id: string }[]>`
      UPDATE privacy.deletion_requests SET status = 'cancelled'
      WHERE user_id = ${userId} AND status = 'pending'
      RETURNING user_id
    `;
    if (rows.length === 0) throw new DomainError("NOT_FOUND", "Активный запрос на удаление не найден", 404);
    return { userId, status: "cancelled" };
  }

  /** Сохранить или обновить Web Push подписку пользователя (Фаза 15). */
  async upsertPushSubscription(input: {
    userId: string;
    ns: "passenger" | "driver";
    endpoint: string;
    p256dh: string;
    auth: string;
    userAgent?: string | null;
  }) {
    const id = newId();
    const now = this.deps.clock.now();
    const rows = await this.deps.sql<{ id: string; ns: string; endpoint: string }[]>`
      INSERT INTO realtime.push_subscriptions (id, user_id, ns, endpoint, p256dh, auth, user_agent, created_at)
      VALUES (${id}, ${input.userId}, ${input.ns}, ${input.endpoint}, ${input.p256dh}, ${input.auth}, ${input.userAgent ?? null}, ${now})
      ON CONFLICT (endpoint) DO UPDATE
      SET user_id = EXCLUDED.user_id, ns = EXCLUDED.ns, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
          user_agent = EXCLUDED.user_agent, failures = 0, expired_at = NULL
      RETURNING id, ns, endpoint
    `;
    return rows[0];
  }

  async listPushSubscriptions(userId: string) {
    return this.deps.sql`
      SELECT id, ns, endpoint, user_agent, created_at, last_success_at
      FROM realtime.push_subscriptions
      WHERE user_id = ${userId} AND expired_at IS NULL
      ORDER BY created_at DESC
    `;
  }

  async deletePushSubscription(userId: string, endpoint: string): Promise<boolean> {
    const rows = await this.deps.sql<{ id: string }[]>`
      DELETE FROM realtime.push_subscriptions WHERE user_id = ${userId} AND endpoint = ${endpoint} RETURNING id
    `;
    return rows.length > 0;
  }

  async listDeployments(limit = 20) {
    return this.deps.sql`
      SELECT id, version, git_sha, environment, status, migrations_applied, smoke_result, triggered_by, started_at, finished_at
      FROM ops.deployments
      ORDER BY started_at DESC
      LIMIT ${Math.max(1, Math.min(100, limit))}
    `;
  }
}
