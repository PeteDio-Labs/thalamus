import type { Provider } from './types';
/**
 * The call tracker. Every model call writes one record here, whatever its result.
 *
 * Records go three places: a ring buffer (the dashboard route), a JSON line on stdout (promtail
 * ships it to Loki), and an optional direct Loki push. The record id is a hash of the caller and
 * request id, so a replay carries the same id and a reader can drop the duplicate. The tracker
 * stores hashes and lengths, never prompt or response text.
 */
import { createHash } from 'node:crypto';
import type { CallRecord } from './types';

export const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

export function callId(caller: string, requestId: string): string {
  return sha(`${caller}\u0000${requestId}`);
}

export interface TrackerOptions {
  ringSize?: number;
  /** Receives each record's JSON line. Defaults to stdout. */
  line?: (s: string) => void;
  lokiUrl?: string;
  /** Loki's query_range URL. Defaults to the push URL with `/push` swapped for `/query_range`. */
  lokiQueryUrl?: string;
  fetchImpl?: typeof fetch;
  /** Called once for each accepted record, after it is stored. A throw is ignored: the feed never fails a call. */
  onRecord?: (r: CallRecord) => void;
}

export class Tracker {
  private ring: CallRecord[] = [];
  private seen = new Set<string>();
  private lokiFailures = 0;
  /** Spend by month and provider. Unlike the ring it never evicts, so Ollama traffic cannot push hosted spend out. */
  private spend = new Map<string, number>();
  /** USD held for batches that have not finished. It counts against the hosted cap until the batch is read. */
  private reserved = 0;
  /** Batch records whose cost `restoreSpend` added back, so a read after a restart does not add it twice. */
  private restoredBatch = new Set<string>();
  /** Who owns each batch the restored records name. It outranks the name a reader gives. */
  private restoredOwner = new Map<string, { caller: string; provider: Provider }>();
  private listeners: Array<(r: CallRecord) => void> = [];
  constructor(private opts: TrackerOptions = {}) {}

  /** Calls `fn` with every record that runs, replays included, so a counter never misses one. */
  subscribe(fn: (r: CallRecord) => void): void {
    this.listeners.push(fn);
  }

  reserve(usd: number): void {
    this.reserved += usd;
  }

  /** True when the restored spend already holds this batch record. */
  batchOwner(batchId: string): { caller: string; provider: Provider } | undefined {
    return this.restoredOwner.get(batchId);
  }

  wasRestored(id: string): boolean {
    return this.restoredBatch.has(id);
  }

  release(usd: number): void {
    this.reserved = Math.max(0, this.reserved - usd);
  }

  record(r: CallRecord): boolean {
    // Spend counts every call that ran, even a replayed id, so reusing a requestId cannot dodge the cap.
    if (r.costUsd > 0) {
      const k = `${r.at.slice(0, 7)}|${r.provider}`;
      this.spend.set(k, (this.spend.get(k) ?? 0) + r.costUsd);
    }
    for (const fn of this.listeners) {
      try {
        fn(r);
      } catch {
        // A broken listener must not stop the audit.
      }
    }
    if (this.seen.has(r.id) && r.result === 'ok') {
      const prior = this.ring.find((x) => x.id === r.id);
      if (prior?.result === 'ok') return false;
    }
    this.seen.add(r.id);
    this.ring.push(r);
    const max = this.opts.ringSize ?? 2000;
    if (this.ring.length > max) this.ring.splice(0, this.ring.length - max);
    const line = JSON.stringify({ event: 'llm_call', ...r });
    (this.opts.line ?? ((s) => process.stdout.write(`${s}\n`)))(line);
    void this.push(line, r.at);
    try {
      this.opts.onRecord?.(r);
    } catch {
      // The warehouse feed must never fail a model call.
    }
    return true;
  }

  private async push(line: string, at: string): Promise<void> {
    if (!this.opts.lokiUrl) return;
    const ns = String(BigInt(Date.parse(at)) * 1_000_000n);
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(this.opts.lokiUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ streams: [{ stream: { job: 'llm-gateway', event: 'llm_call' }, values: [[ns, line]] }] }),
      });
      if (!res.ok) this.lokiFailures++;
    } catch {
      this.lokiFailures++;
    }
  }

  /**
   * Adds this month's recorded spend back from Loki, so a restart does not reset the cap. Call it once at
   * startup, before the first request, so the live counter and the restored one never overlap. It returns
   * what it examined, or the reason it read nothing, and never throws.
   */
  async restoreSpend(now = new Date()): Promise<{ ok: boolean; examined: number; restoredUsd: number; error?: string }> {
    const url = this.opts.lokiQueryUrl ?? this.opts.lokiUrl?.replace('/push', '/query_range');
    if (!url) return { ok: false, examined: 0, restoredUsd: 0, error: 'no Loki URL' };
    const month = now.toISOString().slice(0, 7);
    // Loki refuses a range over 721 hours by default, so a 31-day month reads from 720 hours back at most.
    const start = Math.max(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1), now.getTime() - 720 * 3_600_000);
    const LIMIT = 5000;
    const ids = new Set<string>();
    try {
      const q = new URL(url);
      q.searchParams.set('query', '{job="llm-gateway",event="llm_call"} |~ `"provider":"(haiku|sonnet|opus)"`');
      q.searchParams.set('start', String(BigInt(start) * 1_000_000n));
      q.searchParams.set('end', String(BigInt(now.getTime()) * 1_000_000n));
      q.searchParams.set('limit', String(LIMIT));
      q.searchParams.set('direction', 'forward');
      const res = await (this.opts.fetchImpl ?? fetch)(q, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { ok: false, examined: 0, restoredUsd: 0, error: `loki answered ${res.status}` };
      const j = (await res.json()) as { data?: { result?: Array<{ values: Array<[string, string]> }> } };
      let examined = 0;
      let restoredUsd = 0;
      for (const st of j.data?.result ?? [])
        for (const [, line] of st.values) {
          examined++;
          try {
            const r = JSON.parse(line) as Partial<CallRecord>;
            if (typeof r.costUsd !== 'number' || !(r.costUsd > 0) || typeof r.at !== 'string' || typeof r.provider !== 'string') continue;
            if (!r.at.startsWith(month)) continue;
            if (typeof r.id === 'string') {
              if (ids.has(r.id)) continue;
              ids.add(r.id);
              if (typeof r.batchId === 'string' && typeof r.caller === 'string') {
                this.restoredBatch.add(r.id);
                this.restoredOwner.set(r.batchId, { caller: r.caller, provider: r.provider as Provider });
              }
            }
            const k = `${month}|${r.provider}`;
            this.spend.set(k, (this.spend.get(k) ?? 0) + r.costUsd);
            restoredUsd += r.costUsd;
          } catch {
            // A line that is not a record.
          }
        }
      // Loki returned the oldest records and dropped the rest, so the total is a floor. Say so.
      if (examined >= LIMIT) return { ok: false, examined, restoredUsd, error: `read the ${LIMIT} record limit; spend is undercounted` };
      return { ok: true, examined, restoredUsd };
    } catch (e) {
      return { ok: false, examined: 0, restoredUsd: 0, error: e instanceof Error ? e.message.slice(0, 120) : 'failed' };
    }
  }

  calls(limit = 100): CallRecord[] {
    return this.ring.slice(-limit).reverse();
  }

  /** What the dashboard reads. `examined` says how many records the numbers cover. */
  usage(now = new Date()) {
    const month = now.toISOString().slice(0, 7);
    const by: Record<string, { calls: number; costUsd: number; tokensIn: number; tokensOut: number; errors: number }> = {};
    let examined = 0;
    for (const r of this.ring) {
      if (!r.at.startsWith(month)) continue;
      examined++;
      const k = `${r.provider}:${r.model}`;
      const b = (by[k] ??= { calls: 0, costUsd: 0, tokensIn: 0, tokensOut: 0, errors: 0 });
      b.calls++;
      b.costUsd += r.costUsd;
      b.tokensIn += r.tokensIn;
      b.tokensOut += r.tokensOut;
      if (r.result !== 'ok') b.errors++;
    }
    return { month, examined, ringSize: this.ring.length, lokiFailures: this.lokiFailures, by };
  }

  /** Spend for one provider, or the sum over several, this month. It resets when the process restarts. */
  monthSpend(provider: string | readonly string[], now = new Date()): number {
    const month = now.toISOString().slice(0, 7);
    const list = typeof provider === 'string' ? [provider] : provider;
    return list.reduce((a, p) => a + (this.spend.get(`${month}|${p}`) ?? 0), 0) + (list.some((p) => p !== 'ollama') ? this.reserved : 0);
  }
}
