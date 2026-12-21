import type { Tracker } from '../llm';
import { neverSent } from '../llm/pool';
import { auditDoor, oaiError, sha } from './shared';

export interface UpstreamOptions {
  /** Base URL of a server that speaks the OpenAI route. */
  url: string;
  /** The model name the lane serves. A caller's `model` field is replaced with it. */
  model: string;
  timeoutMs: number;
  /** Requests running at once. Extra requests get 429, never a queue, because a GPU job can run for minutes. */
  maxInflight: number;
  fetchImpl?: typeof fetch;
}

/**
 * Forwards one request to a single upstream lane and audits it. The images and Whisper doors share this.
 * Two things are enforced here and nowhere else: one lane cap (429 beyond it) and one total deadline.
 */
export class Upstream {
  private inflight = 0;
  constructor(private o: UpstreamOptions) {}

  get model(): string {
    return this.o.model;
  }

  async send(path: string, init: { body: BodyInit; headers?: Record<string, string> }, req: Request, caller: string, tracker: Tracker, input: { hash: string; chars: number }, started: number, summarize: (text: string) => { chars: number } = (t) => ({ chars: t.length })): Promise<Response> {
    const fail = (status: number, message: string, error: string) => {
      auditDoor(tracker, caller, this.o.model, 'door', started, input, { result: error.startsWith('too many') ? 'queue_full' : 'error', error });
      return oaiError(status, message, status === 429 ? 'rate_limit_error' : 'server_error');
    };
    if (this.inflight >= this.o.maxInflight) return fail(429, 'the lane is busy, retry shortly', `too many requests in flight (${this.o.maxInflight})`);
    this.inflight++;
    try {
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(this.o.timeoutMs)]);
      let res: Response;
      let text: string;
      try {
        res = await (this.o.fetchImpl ?? fetch)(`${this.o.url.replace(/\/$/, '')}${path}`, { method: 'POST', signal, ...init });
        text = await res.text();
      } catch (e) {
        return fail(502, 'the lane did not answer', `${neverSent(e) ? 'lane unreachable: ' : ''}${((signal.reason instanceof Error ? signal.reason : e) as Error).message.slice(0, 160)}`);
      }
      if (!res.ok) return fail(502, 'the lane refused the request', `lane answered ${res.status}`);
      auditDoor(tracker, caller, this.o.model, 'door', started, input, { result: 'ok', responseHash: sha(text), responseChars: summarize(text).chars });
      return new Response(text, { headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
    } finally {
      this.inflight--;
    }
  }
}
