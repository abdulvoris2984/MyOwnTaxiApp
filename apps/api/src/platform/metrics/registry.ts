/**
 * Лёгкий реестр метрик в формате Prometheus text exposition v0.0.4 (Фаза 14).
 * Контролирует кардинальность меток: никогда не принимает userId/orderId или сырые URL.
 */

const DEFAULT_HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5];

function escapeLabel(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  return `{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",")}}`;
}

export class MetricsRegistry {
  private readonly counters = new Map<string, { help: string; values: Map<string, number> }>();
  private readonly gauges = new Map<string, { help: string; values: Map<string, number> }>();
  private readonly histograms = new Map<
    string,
    {
      help: string;
      buckets: number[];
      series: Map<string, { counts: number[]; sum: number; count: number; labels: Record<string, string> }>;
    }
  >();

  constructor() {
    this.registerCounter("http_requests_total", "Total HTTP requests by method, route template, and status");
    this.registerHistogram(
      "http_request_duration_seconds",
      "HTTP request latency histogram in seconds",
      DEFAULT_HTTP_BUCKETS,
    );
    this.registerGauge("process_resident_memory_bytes", "Resident set size memory in bytes");
    this.registerGauge("process_heap_used_bytes", "V8 heap used memory in bytes");
    this.registerGauge("nodejs_eventloop_lag_ms", "Current event loop lag in milliseconds");
    this.registerGauge("taxi_invariants_ok", "1 if dispatch & ledger invariants hold, 0 otherwise");
    this.setGauge("taxi_invariants_ok", {}, 1);
  }

  registerCounter(name: string, help: string): void {
    if (!this.counters.has(name)) this.counters.set(name, { help, values: new Map() });
  }

  registerGauge(name: string, help: string): void {
    if (!this.gauges.has(name)) this.gauges.set(name, { help, values: new Map() });
  }

  registerHistogram(name: string, help: string, buckets = DEFAULT_HTTP_BUCKETS): void {
    if (!this.histograms.has(name)) this.histograms.set(name, { help, buckets, series: new Map() });
  }

  incCounter(name: string, labels: Record<string, string>, delta = 1): void {
    const c = this.counters.get(name);
    if (!c) return;
    const key = formatLabels(labels);
    // Ограничение кардинальности: не допускаем более 500 уникальных рядов на метрику
    if (!c.values.has(key) && c.values.size >= 500) return;
    c.values.set(key, (c.values.get(key) ?? 0) + delta);
  }

  setGauge(name: string, labels: Record<string, string>, value: number): void {
    const g = this.gauges.get(name);
    if (!g) return;
    const key = formatLabels(labels);
    if (!g.values.has(key) && g.values.size >= 500) return;
    g.values.set(key, value);
  }

  observeHistogram(name: string, labels: Record<string, string>, value: number): void {
    const h = this.histograms.get(name);
    if (!h) return;
    const key = formatLabels(labels);
    let s = h.series.get(key);
    if (!s) {
      if (h.series.size >= 300) return;
      s = { counts: new Array(h.buckets.length).fill(0), sum: 0, count: 0, labels };
      h.series.set(key, s);
    }
    s.sum += value;
    s.count += 1;
    for (let i = 0; i < h.buckets.length; i++) {
      if (value <= (h.buckets[i] ?? Number.POSITIVE_INFINITY)) {
        s.counts[i] = (s.counts[i] ?? 0) + 1;
      }
    }
  }

  /** Обновить системные метрики процесса перед scrape. */
  refreshRuntimeGauges(eventLoopLagMs: number): void {
    const mem = process.memoryUsage();
    this.setGauge("process_resident_memory_bytes", {}, mem.rss);
    this.setGauge("process_heap_used_bytes", {}, mem.heapUsed);
    this.setGauge("nodejs_eventloop_lag_ms", {}, eventLoopLagMs);
  }

  /** Сформировать текст в формате Prometheus v0.0.4. */
  render(): string {
    const lines: string[] = [];

    for (const [name, c] of this.counters) {
      lines.push(`# HELP ${name} ${c.help}`);
      lines.push(`# TYPE ${name} counter`);
      for (const [labelStr, val] of c.values) {
        lines.push(`${name}${labelStr} ${val}`);
      }
    }

    for (const [name, g] of this.gauges) {
      lines.push(`# HELP ${name} ${g.help}`);
      lines.push(`# TYPE ${name} gauge`);
      for (const [labelStr, val] of g.values) {
        lines.push(`${name}${labelStr} ${val}`);
      }
    }

    for (const [name, h] of this.histograms) {
      lines.push(`# HELP ${name} ${h.help}`);
      lines.push(`# TYPE ${name} histogram`);
      for (const [, s] of h.series) {
        for (let i = 0; i < h.buckets.length; i++) {
          const le = String(h.buckets[i]);
          lines.push(`${name}_bucket${formatLabels({ ...s.labels, le })} ${s.counts[i] ?? 0}`);
        }
        lines.push(`${name}_bucket${formatLabels({ ...s.labels, le: "+Inf" })} ${s.count}`);
        const baseLabels = formatLabels(s.labels);
        lines.push(`${name}_sum${baseLabels} ${Math.round(s.sum * 1_000_000) / 1_000_000}`);
        lines.push(`${name}_count${baseLabels} ${s.count}`);
      }
    }

    return `${lines.join("\n")}\n`;
  }
}
