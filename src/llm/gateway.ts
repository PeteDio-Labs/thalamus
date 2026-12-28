/**
 * The model gateway: every model request goes through `ask`. It queues the call per provider,
 * refuses a hosted call (Haiku, Sonnet, Opus) once the shared monthly budget is spent, runs it under a deadline, and writes
 * one tracker record whatever happened. A refusal is a record too, so the audit shows what did not run.
 */
import { randomUUID } from 'node:crypto';
import { validTrace } from '../trace';
import { applyJob } from '../jobs';
import { PriorityQueue, QueueFullError } from './queue';
import { Tracker, callId, sha } from './tracker';
import { HOSTED, UsageError, type CallResult, type LlmRequest, type Provider, type ProviderCall, type CallRecord } from './types';

export interface ProviderSetup {
  model: string;
  call: ProviderCall;
  concurrency: number | (() => number);
  /** USD per million tokens. Ollama is 0. */
  usdPerMTokIn: number;
  usdPerMTokOut: number;
  /** A request whose prompt is over `tokens` is priced at these rates instead. Haiku 5.5 has one. */
  longPrompt?: { tokens: number; usdPerMTokIn: number; usdPerMTokOut: number };
  timeoutMs: number;
  /** Lane names a request may pin. Empty or absent means the lane pin is refused. */
  lanes?: string[];
}

/**
 * USD for one call. The long-prompt rates replace the base rates for the whole request. Cache
 * reads cost 10% of the input rate and cache writes 125% (5-minute cache). The long-prompt
 * threshold counts the whole prompt: fresh, cached and written tokens together.
 */
export function costUsd(s: ProviderSetup, tokensIn: number, tokensOut: number, cacheRead = 0, cacheWrite = 0): number {
  const r = s.longPrompt && tokensIn + cacheRead + cacheWrite > s.longPrompt.tokens ? s.longPrompt : s;
  return (tokensIn * r.usdPerMTokIn + cacheRead * r.usdPerMTokIn * 0.1 + cacheWrite * r.usdPerMTokIn * 1.25 + tokensOut * r.usdPerMTokOut) / 1_000_000;
}

export interface GatewayOptions {
  providers: Partial<Record<Provider, ProviderSetup>>;
  tracker: Tracker;
  /** Monthly cap in USD across every hosted lane. A call is refused once recorded spend reaches it. */
  hostedMonthlyCapUsd: number;
  now?: () => Date;
  /** Render mode: while `active`, a local call from a `live` caller goes to Haiku and every other one is deferred. */
  renderMode?: { active: () => boolean; live: ReadonlySet<string>; lend?: () => Promise<{ lane: string; done: () => void } | null> };
}

/** A chat's messages as the system and prompt that a hosted call takes. */
const flatten = (messages: Array<Record<string, unknown>>) => {
  const text = (system: boolean) => messages.filter((m) => (m.role === 'system') === system).map((m) => String(m.content ?? '')).join('\n\n');
  return { chat: undefined, system: text(true), prompt: text(false) };
};

/** The JSON object in a hosted answer, with any code fence removed. Null when there is none. */
const jsonObject = (answer: string): string | null => {
  const text = answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    return typeof JSON.parse(text) === 'object' ? text : null;
  } catch {
    return null;
  }
};

/** The start of the error on a call that render mode turned away. The caller runs it again after the render. */
export const DEFERRED = 'deferred:';

export interface AskResult {
  ok: boolean;
  text: string;
  /** Ollama's reply message (tool_calls included) for a chat request. */
  message?: Record<string, unknown>;
  doneReason?: string;
  record: CallRecord;
}

export class Gateway {
  private queues = new Map<Provider, PriorityQueue>();
  constructor(private o: GatewayOptions) {
    for (const [p, s] of Object.entries(o.providers) as Array<[Provider, ProviderSetup]>) this.queues.set(p, new PriorityQueue(s.concurrency));
  }

  /** A provider's cap rose: start the calls that wait for it. */
  kick(provider: Provider): void {
    this.queues.get(provider)?.kick();
  }

  depth(): Record<string, number> {
    return Object.fromEntries([...this.queues].map(([p, q]) => [p, q.depth]));
  }

  /**
   * Runs one call. An idempotent call that times out runs once more, and the retry is its own audited record
   * (`retry: true`, id from `<requestId>#retry`), so the audit shows both attempts and the cap counts both.
   */
  async ask(input: LlmRequest): Promise<AskResult> {
    const r = await this.attempt(input);
    const applied = applyJob(input);
    const idempotent = 'req' in applied ? applied.req.idempotent : input.idempotent;
    if (r.record.result !== 'timeout' || !idempotent) return r;
    return this.attempt({ ...input, requestId: `${input.requestId ?? r.record.id}#retry` }, true);
  }

  private async attempt(input: LlmRequest, retry = false): Promise<AskResult> {
    const now = this.o.now ?? (() => new Date());
    const applied = applyJob(input);
    // An unknown class still needs a record, so the request is kept as sent and the error is raised below.
    const req = 'req' in applied ? applied.req : input;
    const setup = this.o.providers[req.provider];
    const enqueued = Date.now();
    const base = {
      id: callId(req.caller, req.requestId ?? randomUUID()),
      at: now().toISOString(),
      caller: req.caller,
      provider: req.provider,
      ...(req.job ? { job: req.job } : {}),
      ...(retry ? { retry: true } : {}),
      model: setup?.model ?? 'unconfigured',
      ...(validTrace(req.traceId ?? req.requestId) ? { traceId: (req.traceId ?? req.requestId)! } : {}),
      promptHash: sha(req.chat ? JSON.stringify(req.chat) : `${req.system ?? ''}\u0000${req.prompt}`),
      promptChars: req.chat ? JSON.stringify(req.chat).length : req.prompt.length + (req.system?.length ?? 0),
    };
    const finish = (result: CallResult, extra: Partial<CallRecord> = {}, text = '', more: Pick<AskResult, 'message' | 'doneReason'> = {}): AskResult => {
      // A chat reply that is only tool calls has no text, so the audit hashes the message instead.
      const basis = text || (more.message ? JSON.stringify(more.message) : '');
      const record: CallRecord = {
        ...base,
        responseHash: basis ? sha(basis) : '',
        responseChars: basis.length,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        queueMs: 0,
        latencyMs: 0,
        result,
        ...extra,
      };
      this.o.tracker.record(record);
      return { ok: result === 'ok', text, record, ...more };
    };

    if ('error' in applied) return finish('error', { error: applied.error });
    // Read twice: on the way in, and again when a call that waited in the queue gets its turn.
    const turnedAway = (): Promise<AskResult> | AskResult | null => {
      if (req.provider !== 'ollama' || req.lent || !this.o.renderMode?.active()) return null;
      const waits = () => finish('error', { error: `${DEFERRED} the lab is rendering; run this again after the render` });
      // A `now` call borrows the spare card, pinned there, and hands it back when it ends.
      const { lend } = this.o.renderMode;
      if (req.now && lend) {
        return lend().then(async (card) => {
          if (!card) return waits();
          try {
            return await this.attempt({ ...input, lane: card.lane, lent: true }, retry);
          } finally {
            card.done();
          }
        });
      }
      // A tool loop or a JSON schema needs the local model, so it waits too. A chat with no tools is one prompt.
      if (this.o.renderMode.live.has(req.caller) && !req.chat?.tools?.length && typeof req.chat?.format !== 'object' && !req.jsonSchema && this.o.providers.haiku) {
        const hosted: LlmRequest = { ...input, provider: 'haiku', lane: undefined, numCtx: undefined, ...(input.chat ? flatten(input.chat.messages) : {}) };
        if (req.chat?.format !== 'json') return this.attempt(hosted, retry);
        // The local model enforces `format`. Haiku is asked for it, and anything else counts as a failed call.
        return this.attempt({ ...hosted, jsonOnly: true, system: `${hosted.system ?? ''}\n\nAnswer with one JSON object and nothing else.` }, retry);
      }
      return waits();
    };
    const away = turnedAway();
    if (away) return away;
    if (req.jsonSchema && req.provider !== 'ollama') return finish('error', { error: 'jsonSchema applies to ollama only' });
    if ((req.lane || req.numCtx) && req.provider !== 'ollama') return finish('error', { error: 'lane and numCtx apply to ollama only' });
    if (req.chat && req.provider !== 'ollama') return finish('error', { error: 'chat requests run on ollama only' });
    if (!setup) return finish('error', { error: `provider ${req.provider} is not configured` });
    if (req.lane && !setup.lanes?.includes(req.lane)) return finish('error', { error: `no ollama lane named ${req.lane.slice(0, 40)}` });
    const overCap = () => HOSTED.includes(req.provider) && this.o.tracker.monthSpend(HOSTED, now()) >= this.o.hostedMonthlyCapUsd;
    const capError = { error: `hosted spend reached the $${this.o.hostedMonthlyCapUsd} monthly cap` };
    if (overCap()) return finish('budget_blocked', capError);

    const q = this.queues.get(req.provider)!;
    try {
      return await q.add(req.priority ?? 5, async () => {
        const started = Date.now();
        const queueMs = started - enqueued;
        // Render mode can start while a call waits. A `now` call borrows the card inside its own turn: queueing a second
        // time would wait for the slot it holds.
        let run = req;
        let card: { lane: string; done: () => void } | null = null;
        const { renderMode } = this.o;
        if (req.now && !req.lent && req.provider === 'ollama' && renderMode?.active() && renderMode.lend) {
          card = await renderMode.lend();
          if (!card) return finish('error', { queueMs, error: `${DEFERRED} the lab is rendering; run this again after the render` });
          run = { ...req, lane: card.lane, lent: true };
        } else {
          const late = turnedAway();
          if (late) return late;
        }
        // Requests queued before any of them spent anything all passed the first check, so check again at run time.
        if (overCap()) return finish('budget_blocked', { queueMs, ...capError });
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), req.timeoutMs ?? setup.timeoutMs);
        try {
          const r = await setup.call(run, ac.signal);
          const cacheRead = r.cacheReadTokens ?? 0;
          const cacheWrite = r.cacheWriteTokens ?? 0;
          const cost = costUsd(setup, r.tokensIn, r.tokensOut, cacheRead, cacheWrite);
          const text = req.jsonOnly ? jsonObject(r.text) : r.text;
          // The tokens are billed either way, so the failed record keeps them.
          if (text === null) return finish('error', { tokensIn: r.tokensIn, tokensOut: r.tokensOut, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, costUsd: cost, queueMs, latencyMs: Date.now() - started, error: 'the hosted answer was not JSON' });
          return finish('ok', { tokensIn: r.tokensIn, tokensOut: r.tokensOut, ...(r.lane ? { lane: r.lane } : {}), ...(r.hops ? { hops: r.hops } : {}), ...(r.model ? { model: r.model } : {}), ...(cacheRead || cacheWrite ? { cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite } : {}), costUsd: cost, queueMs, latencyMs: Date.now() - started }, text, { message: r.message, doneReason: r.doneReason });
        } catch (e) {
          const timedOut = ac.signal.aborted;
          // A timed-out hosted call may still bill what it generated, so charge the worst case: the prompt and the full output budget.
          // A first call may write the prompt to the cache at 125% of the input rate, so the worst case bills the prompt as a cache write.
          const worst = timedOut && HOSTED.includes(req.provider) ? { tokensIn: 0, cacheWriteTokens: Math.ceil(base.promptChars / 4), tokensOut: req.maxTokens ?? 1024 } : null;
          const billed = worst
            ? { ...worst, costUsd: costUsd(setup, 0, worst.tokensOut, 0, worst.cacheWriteTokens) }
            : e instanceof UsageError
              ? { tokensIn: e.tokensIn, tokensOut: e.tokensOut, cacheReadTokens: e.cacheReadTokens, cacheWriteTokens: e.cacheWriteTokens, costUsd: costUsd(setup, e.tokensIn, e.tokensOut, e.cacheReadTokens, e.cacheWriteTokens) }
              : {};
          return finish(timedOut ? 'timeout' : 'error', { queueMs, latencyMs: Date.now() - started, ...((e as { lane?: string }).lane ? { lane: (e as { lane: string }).lane } : {}), ...((e as { hops?: string[] }).hops ? { hops: (e as { hops: string[] }).hops } : {}), ...billed, error: timedOut ? `no answer in ${req.timeoutMs ?? setup.timeoutMs} ms` : (e as Error).message.slice(0, 200) });
        } finally {
          clearTimeout(timer);
          card?.done();
        }
      });
    } catch (e) {
      if (e instanceof QueueFullError) return finish('queue_full', { error: e.message });
      throw e;
    }
  }
}
