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
  /** Sent as a bearer to the lane when set (the ComfyUI shim requires one). Never logged. */
  token?: string;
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

  /** Holds one slot while `fn` runs, so a caller cannot start more work than the lane allows. A full lane answers 429 before any body is read. */
  async guard(caller: string, tracker: Tracker, started: number, fn: () => Promise<Response>): Promise<Response> {
    if (this.inflight >= this.o.maxInflight) {
      auditDoor(tracker, caller, this.o.model, 'door', started, { hash: '', chars: 0 }, { result: 'queue_full', error: `too many requests in flight (${this.o.maxInflight})` });
      return oaiError(429, 'the lane is busy, retry shortly', 'rate_limit_error');
    }
    this.inflight++;
    try {
      return await fn();
    } finally {
      this.inflight--;
    }
  }

  /** Forwards to the lane. Call it inside `guard`. `valid` rejects a 200 whose body is not what the route promises. */
  async send(path: string, init: { body: BodyInit; headers?: Record<string, string> }, req: Request, caller: string, tracker: Tracker, input: { hash: string; chars: number }, started: number, valid: (text: string, contentType: string) => boolean = () => true): Promise<Response> {
    const fail = (status: number, message: string, error: string) => {
      auditDoor(tracker, caller, this.o.model, 'door', started, input, { result: 'error', error });
      return oaiError(status, message, status === 429 ? 'rate_limit_error' : 'server_error');
    };
    {
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(this.o.timeoutMs)]);
      let res: Response;
      let text: string;
      try {
        res = await (this.o.fetchImpl ?? fetch)(`${this.o.url.replace(/\/$/, '')}${path}`, { method: 'POST', redirect: 'error', signal, ...init, headers: { ...init.headers, ...(this.o.token ? { authorization: `Bearer ${this.o.token}` } : {}) } });
        text = await res.text();
      } catch (e) {
        return fail(502, 'the lane did not answer', `${neverSent(e) ? 'lane unreachable: ' : ''}${((signal.reason instanceof Error ? signal.reason : e) as Error).message.slice(0, 160)}`);
      }
      if (!res.ok) return fail(502, 'the lane refused the request', `lane answered ${res.status}`);
      const type = res.headers.get('content-type') ?? 'application/json';
      if (!valid(text, type)) return fail(502, 'the lane sent a reply this route cannot use', 'lane reply failed validation');
      auditDoor(tracker, caller, this.o.model, 'door', started, input, { result: 'ok', responseHash: sha(text), responseChars: text.length });
      return new Response(text, { headers: { 'content-type': type } });
    }
  }
}
