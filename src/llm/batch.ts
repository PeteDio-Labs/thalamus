/**
 * Hosted batch lane (PET-1191). The Message Batches API runs requests in the background at half price, so it
 * suits work nobody waits for: a nightly judge, paper summaries. A batch shares the hosted monthly cap.
 *
 * Submit reserves the worst case against the cap, so a second submit cannot overspend it. When the batch has
 * ended, `fetch` writes one audit record per request with the real cost, releases the reservation and returns the
 * texts. A record never holds text. The reservation is in memory: after a restart the reservation is gone, and
 * the cap counts the batch's cost again when its results are fetched.
 */
import { callId, sha, type Tracker } from './tracker';
import { HOSTED, type CallRecord, type Provider } from './types';
import { costUsd, type ProviderSetup } from './gateway';

export const BATCH_DISCOUNT = 0.5;
const MAX_REQUESTS = 100;
const API = 'https://api.anthropic.com/v1/messages/batches';

export interface BatchItem {
  id: string;
  prompt: string;
  system?: string;
  maxTokens?: number;
}

export interface BatchResultItem {
  id: string;
  ok: boolean;
  text: string;
  error?: string;
  record?: CallRecord;
}

export type BatchOutcome =
  | { ok: false; status: number; error: string }
  | { ok: true; batchId: string; processing: 'in_progress' | 'canceling' | 'ended'; counts: Record<string, number>; results?: BatchResultItem[]; unreadableLines?: number };

interface Pending {
  caller: string;
  provider: Provider;
  reservedUsd: number;
  at: number;
  prompts: Map<string, number>;
  /** The results were read and recorded. */
  done: boolean;
}

export interface BatcherOptions {
  getKey: () => string | null;
  setups: Partial<Record<Provider, ProviderSetup>>;
  tracker: Tracker;
  capUsd: number;
  effort?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export class Batcher {
  private pending = new Map<string, Pending>();
  constructor(private o: BatcherOptions) {}

  private hdr(key: string) {
    return { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  }

  /** Worst case for the batch: every prompt token as a cache write, every output token at max, at the batch price. */
  private worst(setup: ProviderSetup, items: BatchItem[]): number {
    return items.reduce((a, i) => a + costUsd(setup, 0, i.maxTokens ?? 1024, 0, Math.ceil(((i.system?.length ?? 0) + i.prompt.length) / 4)), 0) * BATCH_DISCOUNT;
  }

  /**
   * A batch Anthropic has not finished in 26 hours has expired (the limit is 24), so its reservation is released.
   * The batch stays readable: Anthropic keeps results for 29 days, and a late first read still records its cost.
   */
  private sweep(now: Date): void {
    for (const m of this.pending.values()) {
      if (now.getTime() - m.at > 26 * 3_600_000) this.releaseOnce(m);
    }
  }

  private releaseOnce(m: Pending): void {
    this.o.tracker.release(m.reservedUsd);
    m.reservedUsd = 0;
  }

  async submit(caller: string, provider: Provider, items: BatchItem[]): Promise<BatchOutcome> {
    const f = this.o.fetchImpl ?? fetch;
    const setup = this.o.setups[provider];
    if (!HOSTED.includes(provider) || !setup) return { ok: false, status: 400, error: `provider ${provider} has no batch lane` };
    if (items.length < 1 || items.length > MAX_REQUESTS) return { ok: false, status: 400, error: `a batch holds 1-${MAX_REQUESTS} requests` };
    if (new Set(items.map((i) => i.id)).size !== items.length) return { ok: false, status: 400, error: 'request ids must be unique' };
    const key = this.o.getKey();
    if (!key) return { ok: false, status: 503, error: 'anthropic key is not loaded from Vault' };
    const reserve = this.worst(setup, items);
    const now = this.o.now?.() ?? new Date();
    this.sweep(now);
    if (this.o.tracker.monthSpend(HOSTED, now) + reserve > this.o.capUsd) return { ok: false, status: 429, error: `batch could cost up to $${reserve.toFixed(2)} and would pass the $${this.o.capUsd} monthly cap` };
    const effort = this.o.effort ?? 'low';
    // Reserve before the request leaves, so parallel submits see each other. Every failure below releases it.
    this.o.tracker.reserve(reserve);
    let res: Response;
    try {
      res = await f(API, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: this.hdr(key),
      body: JSON.stringify({
        requests: items.map((i) => ({
          custom_id: i.id,
          params: {
            model: setup.model,
            max_tokens: i.maxTokens ?? 1024,
            output_config: { effort },
            ...(i.system ? { system: i.system } : {}),
            messages: [{ role: 'user', content: i.prompt }],
          },
        })),
      }),
    });
    } catch (e) {
      this.o.tracker.release(reserve);
      return { ok: false, status: 502, error: `the batch request failed: ${e instanceof Error ? e.message.slice(0, 100) : 'unknown'}` };
    }
    let j: { id?: string; processing_status?: string; request_counts?: Record<string, number> } = {};
    if (res.ok) j = (await res.json().catch(() => ({}))) as typeof j;
    if (!res.ok || !j.id) {
      this.o.tracker.release(reserve);
      return { ok: false, status: 502, error: res.ok ? 'anthropic returned no batch id' : `anthropic answered ${res.status}` };
    }
    this.pending.set(j.id, { caller, provider, reservedUsd: reserve, at: now.getTime(), prompts: new Map(items.map((i) => [i.id, ((i.system?.length ?? 0) + i.prompt.length)])), done: false });
    return { ok: true, batchId: j.id, processing: (j.processing_status as 'in_progress') ?? 'in_progress', counts: j.request_counts ?? {} };
  }

  /** Reads a batch. When it has ended, records each request once and returns the texts. */
  async fetch(batchId: string, hint?: { caller: string; provider: Provider }, mayRead: (owner: string) => boolean = () => true): Promise<BatchOutcome> {
    const f = this.o.fetchImpl ?? fetch;
    const key = this.o.getKey();
    if (!key) return { ok: false, status: 503, error: 'anthropic key is not loaded from Vault' };
    const known = this.o.tracker.batchOwner(batchId) ?? hint;
    const meta = this.pending.get(batchId) ?? (known ? { caller: known.caller, provider: known.provider, reservedUsd: 0, at: Date.now(), prompts: new Map<string, number>(), done: false } : null);
    if (!meta) return { ok: false, status: 404, error: 'unknown batch: the gateway restarted; pass caller and provider' };
    // The same answer as an unknown id, so a caller cannot tell that another caller's batch exists.
    if (!mayRead(meta.caller)) return { ok: false, status: 404, error: 'unknown batch: the gateway restarted; pass caller and provider' };
    const setup = this.o.setups[meta.provider];
    if (!setup) return { ok: false, status: 400, error: 'provider is not configured' };
    this.sweep(this.o.now?.() ?? new Date());
    let s: { processing_status: 'in_progress' | 'canceling' | 'ended'; request_counts?: Record<string, number>; results_url?: string | null };
    let body = '';
    try {
      const st = await f(`${API}/${encodeURIComponent(batchId)}`, { redirect: 'error', signal: AbortSignal.timeout(15_000), headers: this.hdr(key) });
      if (!st.ok) return { ok: false, status: 502, error: `anthropic answered ${st.status}` };
      s = (await st.json()) as typeof s;
      if (s.processing_status === 'ended' && s.results_url && !meta.done) {
        // The key goes only to Anthropic's own host.
        if (!s.results_url.startsWith('https://api.anthropic.com/')) return { ok: false, status: 502, error: 'results_url is not on api.anthropic.com' };
        const rr = await f(s.results_url, { redirect: 'error', signal: AbortSignal.timeout(30_000), headers: this.hdr(key) });
        if (!rr.ok) return { ok: false, status: 502, error: `anthropic answered ${rr.status} for the results` };
        body = await rr.text();
      }
    } catch (e) {
      return { ok: false, status: 502, error: `the batch read failed: ${e instanceof Error ? e.message.slice(0, 100) : 'unknown'}` };
    }
    const counts = s.request_counts ?? {};
    if (s.processing_status !== 'ended' || !s.results_url) return { ok: true, batchId, processing: s.processing_status, counts };
    // The map is read again: after a restart, two reads at once each build their own entry.
    if (meta.done || this.pending.get(batchId)?.done) return { ok: false, status: 409, error: 'this batch was already read and recorded' };
    // Parse every line first, then record. A read that fails above records nothing, so a retry cannot count twice.
    type Line = { custom_id?: string; result?: { type?: string; message?: { content?: Array<{ type: string; text?: string }>; usage?: Record<string, number> }; error?: { message?: string } } };
    const lines: Line[] = [];
    let unreadable = 0;
    for (const line of body.split('\n')) {
      if (!line.trim()) continue;
      try {
        lines.push(JSON.parse(line) as Line);
      } catch {
        unreadable++;
      }
    }
    meta.done = true;
    this.pending.set(batchId, meta);
    this.releaseOnce(meta);
    const now = (this.o.now?.() ?? new Date()).toISOString();
    const results: BatchResultItem[] = [];
    for (const r of lines) {
      const id = r.custom_id ?? '';
      const m = r.result?.message;
      const text = (m?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
      const u = m?.usage ?? {};
      const tokensIn = u.input_tokens ?? 0;
      const tokensOut = u.output_tokens ?? 0;
      const cacheReadTokens = u.cache_read_input_tokens ?? 0;
      const cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
      const ok = r.result?.type === 'succeeded' && text.length > 0;
      const cost = costUsd(setup, tokensIn, tokensOut, cacheReadTokens, cacheWriteTokens) * BATCH_DISCOUNT;
      const record: CallRecord = {
        id: callId(meta.caller, `${batchId}:${id}`),
        at: now,
        caller: meta.caller,
        provider: meta.provider,
        model: setup.model,
        batchId,
        promptHash: '',
        responseHash: text ? sha(text) : '',
        promptChars: meta.prompts.get(id) ?? 0,
        responseChars: text.length,
        tokensIn,
        tokensOut,
        ...(cacheReadTokens || cacheWriteTokens ? { cacheReadTokens, cacheWriteTokens } : {}),
        costUsd: cost,
        queueMs: 0,
        latencyMs: 0,
        result: ok ? 'ok' : 'error',
        ...(ok ? {} : { error: (r.result?.type === 'errored' ? r.result.error?.message : `request ${r.result?.type ?? 'unknown'}`)?.slice(0, 200) ?? 'no text' }),
      };
      // A read before a restart already charged this request, and the restored spend holds it.
      if (!this.o.tracker.wasRestored(record.id)) this.o.tracker.record(record);
      results.push({ id, ok, text, ...(ok ? {} : { error: record.error }), record });
    }
    return { ok: true, batchId, processing: 'ended', counts, results, ...(unreadable ? { unreadableLines: unreadable } : {}) };
  }
}
