// Prometheus metrics for the gateway (PET-1079). Counters count from process start, and Prometheus
// reads a restart as a counter reset. Labels hold caller, provider, lane and result only: never a
// prompt, a response or an id. The scrape also probes each Ollama lane, so `thalamus_lane_up` reports
// what a call would meet now and not only the last failure.
import type { Gateway, LinkStatus, OllamaPool, Tracker } from "./llm";
import type { CallRecord } from "./llm";
import { HOSTED } from "./llm";
import type { Cortex } from "./cortex/cortex";
import type { SharedUse } from "./sharedUse";

const BUCKETS = [0.5, 1, 2, 5, 10, 20, 40, 60, 120];

interface Hist {
  counts: number[];
  sum: number;
  count: number;
}

const esc = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labels = (l: Record<string, string>): string => `{${Object.entries(l).map(([k, v]) => `${k}="${esc(v)}"`).join(",")}}`;
const num = (n: number): string => (Number.isFinite(n) ? String(n) : "0");

export interface MetricsSources {
  tracker: Tracker;
  gateway: Gateway;
  capUsd: number;
  pool?: OllamaPool | null;
  /** The Cortex GPU pool. When set, it replaces `pool` for lane state and adds mode and lease gauges. */
  cortex?: Cortex;
  links?: () => LinkStatus | null;
  /** Requests that signed in with the shared LLM_ASK_TOKEN. */
  sharedUse?: SharedUse;
  /** Ollama's URL when no pool runs, so the one lane still reports up or down. */
  ollamaUrl?: string;
  fetchImpl?: typeof fetch;
  /** Extra exposition text from a feature that owns its own state, such as the coding mode and lease. */
  extra?: () => string;
}

export class Metrics {
  private calls = new Map<string, number>();
  private tokens = new Map<string, number>();
  private cost = new Map<string, number>();
  private latency = new Map<string, Hist>();
  private queue = new Map<string, Hist>();
  private failovers = 0;
  private lastCallAt = new Map<string, number>();
  private codingSince = 0;

  constructor(private s: MetricsSources) {
    s.tracker.subscribe((r) => this.observe(r));
  }

  private observe(r: CallRecord): void {
    const lane = r.lane ?? "none";
    const key = JSON.stringify([r.caller, r.provider, lane, r.result]);
    this.calls.set(key, (this.calls.get(key) ?? 0) + 1);
    for (const [dir, n] of [["in", r.tokensIn], ["out", r.tokensOut], ["cache_read", r.cacheReadTokens ?? 0], ["cache_write", r.cacheWriteTokens ?? 0]] as const) {
      if (!n) continue;
      const k = JSON.stringify([r.caller, r.provider, lane, dir]);
      this.tokens.set(k, (this.tokens.get(k) ?? 0) + n);
    }
    if (r.costUsd > 0) {
      const k = JSON.stringify([r.caller, r.provider]);
      this.cost.set(k, (this.cost.get(k) ?? 0) + r.costUsd);
    }
    if ((r.hops?.length ?? 0) > 1) this.failovers++;
    if (r.result === "ok") this.lastCallAt.set(lane, Date.parse(r.at) / 1000);
    // Refusals never ran, so they carry no latency to average.
    if (r.result !== "budget_blocked" && r.result !== "queue_full") {
      this.hist(this.latency, JSON.stringify([r.provider, lane]), (r.latencyMs || 0) / 1000);
      this.hist(this.queue, JSON.stringify([r.provider]), (r.queueMs || 0) / 1000);
    }
  }

  private hist(m: Map<string, Hist>, k: string, v: number): void {
    const h = m.get(k) ?? { counts: BUCKETS.map(() => 0), sum: 0, count: 0 };
    BUCKETS.forEach((b, i) => {
      if (v <= b) h.counts[i]!++;
    });
    h.sum += v;
    h.count++;
    m.set(k, h);
  }

  private async laneUp(): Promise<Array<{ lane: string; model: string; up: boolean; marked: boolean; inflight: number }>> {
    const f = this.s.fetchImpl ?? fetch;
    const probe = async (url: string): Promise<boolean> => {
      try {
        return (await f(`${url.replace(/\/$/, "")}/api/version`, { signal: AbortSignal.timeout(2000) })).ok;
      } catch {
        return false;
      }
    };
    const cortex = this.s.cortex;
    if (cortex) {
      // Cortex probes every lane itself, so read its health and do not probe a second time.
      return cortex.lanes.map((l) => ({ lane: l.id, model: l.models.short ?? "", up: cortex.health.get(l.id)?.up ?? false, marked: false, inflight: 0 }));
    }
    const pool = this.s.pool;
    if (pool) {
      const health = pool.health();
      return Promise.all(
        pool.lanes.map(async (l) => {
          const h = health.find((x) => x.lane === l.name);
          return { lane: l.name, model: l.model, up: await probe(l.url), marked: h?.down ?? false, inflight: h?.inflight ?? 0 };
        }),
      );
    }
    return this.s.ollamaUrl ? [{ lane: "default", model: "", up: await probe(this.s.ollamaUrl), marked: false, inflight: 0 }] : [];
  }

  /** Prometheus text exposition (format 0.0.4). */
  async render(): Promise<string> {
    const out: string[] = [];
    // Each scrape notes when coding mode began, so "stuck for an hour" is a query on the scrape series.
    const nowMode = this.s.cortex?.mode();
    if (nowMode === "coding") this.codingSince ||= Math.floor(Date.now() / 1000);
    else this.codingSince = 0;
    const head = (name: string, type: string, help: string) => out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    const lanes = await this.laneUp();

    head("thalamus_up", "gauge", "1 while the gateway process answers a scrape.");
    out.push("thalamus_up 1");

    head("thalamus_calls_total", "counter", "Model calls by caller, provider, lane and result, since process start.");
    for (const [k, v] of this.calls) {
      const [caller, provider, lane, result] = JSON.parse(k) as string[];
      out.push(`thalamus_calls_total${labels({ caller: caller!, provider: provider!, lane: lane!, result: result! })} ${v}`);
    }
    head("thalamus_tokens_total", "counter", "Tokens by caller, provider, lane and direction (in, out, cache_read, cache_write).");
    for (const [k, v] of this.tokens) {
      const [caller, provider, lane, direction] = JSON.parse(k) as string[];
      out.push(`thalamus_tokens_total${labels({ caller: caller!, provider: provider!, lane: lane!, direction: direction! })} ${v}`);
    }
    if (this.s.sharedUse) {
      head("thalamus_shared_token_requests_total", "counter", "Requests that signed in with the shared LLM_ASK_TOKEN, by route and claimed caller, since process start.");
      for (const u of this.s.sharedUse.entries()) out.push(`thalamus_shared_token_requests_total${labels({ route: u.route, caller: u.caller })} ${u.count}`);
    }
    head("thalamus_cost_usd_total", "counter", "Hosted spend in USD by caller and provider, since process start.");
    for (const [k, v] of this.cost) {
      const [caller, provider] = JSON.parse(k) as string[];
      out.push(`thalamus_cost_usd_total${labels({ caller: caller!, provider: provider! })} ${num(v)}`);
    }
    head("thalamus_failovers_total", "counter", "Calls that tried more than one Ollama lane.");
    out.push(`thalamus_failovers_total ${this.failovers}`);

    for (const [name, help, m, names] of [
      ["thalamus_call_seconds", "Run time of a call, from start to answer.", this.latency, ["provider", "lane"]],
      ["thalamus_queue_seconds", "Time a call waited in the queue before it ran.", this.queue, ["provider"]],
    ] as const) {
      head(name, "histogram", help);
      for (const [k, h] of m) {
        const vals = JSON.parse(k) as string[];
        const base = Object.fromEntries(names.map((n, i) => [n, vals[i]!]));
        BUCKETS.forEach((b, i) => out.push(`${name}_bucket${labels({ ...base, le: String(b) })} ${h.counts[i]}`));
        out.push(`${name}_bucket${labels({ ...base, le: "+Inf" })} ${h.count}`, `${name}_sum${labels(base)} ${num(h.sum)}`, `${name}_count${labels(base)} ${h.count}`);
      }
    }

    head("thalamus_queue_depth", "gauge", "Calls waiting in each provider's queue.");
    for (const [p, d] of Object.entries(this.s.gateway.depth())) out.push(`thalamus_queue_depth${labels({ provider: p })} ${d}`);

    const spent = this.s.tracker.monthSpend(HOSTED);
    head("thalamus_hosted_spend_usd", "gauge", "Hosted spend this month, including money held for running batches.");
    out.push(`thalamus_hosted_spend_usd ${num(spent)}`);
    head("thalamus_hosted_cap_usd", "gauge", "The monthly cap on hosted spend.");
    out.push(`thalamus_hosted_cap_usd ${num(this.s.capUsd)}`);

    head("thalamus_lane_up", "gauge", "1 when the lane's Ollama answers /api/version now.");
    for (const l of lanes) out.push(`thalamus_lane_up${labels({ lane: l.lane, model: l.model })} ${l.up ? 1 : 0}`);
    head("thalamus_lane_marked_down", "gauge", "1 while the pool skips the lane after a refused connection.");
    for (const l of lanes) out.push(`thalamus_lane_marked_down${labels({ lane: l.lane })} ${l.marked ? 1 : 0}`);
    head("thalamus_lane_inflight", "gauge", "Calls running on the lane now.");
    for (const l of lanes) out.push(`thalamus_lane_inflight${labels({ lane: l.lane })} ${l.inflight}`);
    head("thalamus_lane_last_ok_timestamp_seconds", "gauge", "Unix time of the lane's last successful call since process start.");
    for (const [lane, t] of this.lastCallAt) out.push(`thalamus_lane_last_ok_timestamp_seconds${labels({ lane })} ${num(t)}`);

    const links = this.s.links?.();
    head("thalamus_anthropic_link_up", "gauge", "1 when the hosted key works. Absent until the first probe, 0 with no key.");
    if (links) out.push(`thalamus_anthropic_link_up ${links.anthropic.connected ? 1 : 0}`);
    head("thalamus_anthropic_enabled", "gauge", "1 when the hosted lanes are switched on.");
    if (links) out.push(`thalamus_anthropic_enabled ${links.anthropic.enabled ? 1 : 0}`);

    const cortex = this.s.cortex;
    if (cortex) {
      const st = cortex.status();
      head("thalamus_coding_mode", "gauge", "1 while the GPU pool is in coding mode (a coder lease is open or forced).");
      out.push(`thalamus_coding_mode ${st.mode === "coding" ? 1 : 0}`);
      head("thalamus_coding_forced", "gauge", "1 while a person forced the mode, so the lease does not decide it.");
      out.push(`thalamus_coding_forced ${st.override ? 1 : 0}`);
      head("thalamus_coder_inflight", "gauge", "Coder requests running now.");
      out.push(`thalamus_coder_inflight ${st.coderInflight}`);
      head("thalamus_coding_lease_ends_timestamp_seconds", "gauge", "Unix time the coding lease ends. 0 when no lease is open.");
      out.push(`thalamus_coding_lease_ends_timestamp_seconds ${st.leaseEndsAt ? Math.floor(Date.parse(st.leaseEndsAt) / 1000) : 0}`);
      head("thalamus_coding_mode_since_timestamp_seconds", "gauge", "Unix time the gateway last entered coding mode, 0 while normal.");
      out.push(`thalamus_coding_mode_since_timestamp_seconds ${this.codingSince}`);
    }
    const extra = this.s.extra?.();
    if (extra) out.push(extra.trimEnd());
    return `${out.join("\n")}\n`;
  }
}

/** A Response for GET /metrics. */
export async function metricsResponse(m: Metrics): Promise<Response> {
  return new Response(await m.render(), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" } });
}

/** The handler for the metrics-only listener. It serves /metrics and nothing else, so the API stays on loopback. */
export function createMetricsApp(m: Metrics) {
  return async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    if (pathname === "/metrics" && req.method === "GET") return metricsResponse(m);
    return new Response("not found", { status: 404 });
  };
}
