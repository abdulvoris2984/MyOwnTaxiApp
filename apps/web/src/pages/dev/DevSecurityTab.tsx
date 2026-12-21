import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { apiRequest } from "../../api/client";
import { useToasts } from "../../stores/toasts";

export function DevSecurityTab() {
  const pushToast = useToasts((s) => s.push);
  const [metricsText, setMetricsText] = useState<string | null>(null);
  const [subjectId, setSubjectId] = useState("019ac000-0000-7000-8000-000000000201");
  const [rule, setRule] = useState<
    "gps_spoof_perfect_track" | "cancel_abuse" | "surge_manipulation" | "promo_multiaccount" | "collusion_pair"
  >("surge_manipulation");

  const cases = useQuery({
    queryKey: ["admin", "risk", "cases"],
    queryFn: () =>
      apiRequest("/api/v1/admin/risk/cases", {
        schema: z.object({ items: z.array(z.record(z.string(), z.unknown())) }),
      }),
    retry: false,
  });

  const emitSignal = useMutation({
    mutationFn: () =>
      apiRequest("/api/v1/dev/risk/signal", {
        method: "POST",
        body: { subjectType: "driver", subjectId, rule },
        schema: z.object({ signalId: z.string(), totalScore: z.number(), caseId: z.string().nullable() }),
      }),
    onSuccess: (d) => {
      cases.refetch();
      pushToast({
        kind: "info",
        title: d.caseId ? `Открыт кейс антифрода (score=${d.totalScore})` : `Сигнал записан (score=${d.totalScore})`,
      });
    },
    onError: (e: Error) => pushToast({ kind: "error", title: e.message }),
  });

  async function loadPrometheusMetrics() {
    try {
      const res = await fetch("/metrics");
      setMetricsText(await res.text());
    } catch (e) {
      pushToast({ kind: "error", title: (e as Error).message });
    }
  }

  return (
    <div className="list" style={{ marginTop: "var(--space-3)" }}>
      <div className="grid">
        <div className="card list">
          <div className="card__head">Prometheus /metrics (RED и системные метрики)</div>
          <div className="row" style={{ gap: 8, justifyContent: "flex-start" }}>
            <button type="button" className="btn btn--accent" onClick={loadPrometheusMetrics}>
              Загрузить /metrics
            </button>
          </div>
          {metricsText ? (
            <pre className="json-pre mono" style={{ maxHeight: 260, overflowY: "auto" }}>
              {metricsText}
            </pre>
          ) : (
            <div className="muted">
              Нажмите «Загрузить /metrics», чтобы увидеть live-снимок в формате Prometheus v0.0.4.
            </div>
          )}
        </div>

        <div className="card list">
          <div className="card__head">Движок антифрода (сигналы и кейсы)</div>
          <input
            className="input mono"
            value={subjectId}
            onChange={(e) => setSubjectId(e.target.value)}
            placeholder="UUID субъекта"
          />
          <select className="input" value={rule} onChange={(e) => setRule(e.target.value as typeof rule)}>
            <option value="surge_manipulation">surge_manipulation (вес 50 → сразу кейс)</option>
            <option value="gps_spoof_perfect_track">gps_spoof_perfect_track (вес 45)</option>
            <option value="promo_multiaccount">promo_multiaccount (вес 40)</option>
            <option value="cancel_abuse">cancel_abuse (вес 30)</option>
            <option value="collusion_pair">collusion_pair (вес 60)</option>
          </select>
          <button
            type="button"
            className="btn btn--accent"
            disabled={emitSignal.isPending}
            onClick={() => emitSignal.mutate()}
          >
            Отправить сигнал риска
          </button>
          {cases.data && (
            <div className="muted mono">
              Кейсов в очереди: <strong>{cases.data.items.length}</strong>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
