import { neverSent } from '../llm/pool';
import type { Tracker } from '../llm';
import { BodyError, auditDoor, oaiError, readCapped, sha, type DoorLane } from './shared';

const MAX_INPUTS = 64;
const MAX_CHARS = 8_000;
const MAX_BODY = 1_000_000;

export interface EmbedOptions {
  lanes: DoorLane[];
  /** The one model every lane serves. A caller's `model` field is ignored, so the index never mixes models. */
  model: string;
  timeoutMs?: number;
  /** Lanes that refused a connection are skipped this long. */
  downMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * POST /v1/embeddings (OpenAI shape), using Ollama's /api/embed. The lanes are in failover order: the first
 * one serves every call, and a later one serves only while the earlier ones refuse the connection. A reset
 * or a timeout does not move on, because the lane may have run the request. That call fails, and the lane is
 * skipped like a refused one, so the next call goes to the fallback.
 * Every lane serves the same model, so an index built on one lane stays valid on the other.
 */
export class EmbeddingsDoor {
  private downUntil = new Map<string, number>();
  constructor(private o: EmbedOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private order(): DoorLane[] {
    const up = this.o.lanes.filter((l) => (this.downUntil.get(l.name) ?? 0) <= this.now());
    return [...up, ...this.o.lanes.filter((l) => !up.includes(l))];
  }

  private skip(lane: DoorLane): void {
    this.downUntil.set(lane.name, this.now() + (this.o.downMs ?? 30_000));
  }

  async handle(req: Request, caller: string, tracker: Tracker): Promise<Response> {
    const started = Date.now();
    let input = { hash: '', chars: 0 };
    const fail = (status: number, message: string, error: string, lane?: string) => {
      auditDoor(tracker, caller, this.o.model, lane, started, input, { result: 'error', error });
      return oaiError(status, message, status >= 500 ? 'server_error' : 'invalid_request_error');
    };
    let raw: string;
    try {
      const bytes = await readCapped(req, MAX_BODY, 10_000);
      raw = new TextDecoder().decode(bytes);
      input = { hash: sha(raw), chars: bytes.length };
    } catch (err) {
      if (err instanceof BodyError) return fail(err.status, err.message, err.message);
      throw err;
    }
    let b: Record<string, unknown>;
    try {
      b = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return fail(400, 'body must be JSON', 'body not JSON');
    }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(400, 'body must be an object', 'body not an object');
    const inputs = typeof b.input === 'string' ? [b.input] : b.input;
    if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > MAX_INPUTS || !inputs.every((s) => typeof s === 'string' && s.length > 0 && s.length <= MAX_CHARS)) {
      return fail(400, `input must be a string or 1-${MAX_INPUTS} strings of 1-${MAX_CHARS} chars`, 'bad input');
    }
    if (b.encoding_format !== undefined && b.encoding_format !== 'float' && b.encoding_format !== 'base64') return fail(400, 'encoding_format must be float or base64', 'bad encoding_format');
    const base64 = b.encoding_format === 'base64';
    let last = 'none';
    for (const lane of this.order()) {
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(this.o.timeoutMs ?? 30_000)]);
      let res: Response;
      try {
        res = await (this.o.fetchImpl ?? fetch)(`${lane.url}/api/embed`, { method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: lane.model ?? this.o.model, input: inputs }) });
      } catch (e) {
        if (neverSent(e) && !signal.aborted) {
          this.skip(lane);
          last = (e as Error).message.slice(0, 120);
          continue;
        }
        // A caller that hung up says nothing about the lane.
        if (!req.signal.aborted) this.skip(lane);
        return fail(502, 'the embedding lane did not answer', (e as Error).message.slice(0, 160), lane.name);
      }
      // A token door refused the token, or could not reach Ollama. An embedding changes nothing, so the next
      // lane can serve this call (PET-965).
      if ([401, 403, 502, 503].includes(res.status)) {
        this.skip(lane);
        last = `lane answered ${res.status}`;
        continue;
      }
      if (!res.ok) {
        // 404 is a missing model and 5xx a broken server. Any other status can come from the input.
        if (res.status === 404 || res.status >= 500) this.skip(lane);
        return fail(502, 'the embedding lane refused the request', `lane answered ${res.status}`, lane.name);
      }
      let j: { embeddings?: unknown; prompt_eval_count?: number };
      try {
        j = (await res.json()) as typeof j;
      } catch {
        if (!req.signal.aborted) this.skip(lane);
        return fail(502, 'the embedding lane sent a bad reply', 'lane reply not JSON', lane.name);
      }
      const vecs = j.embeddings;
      if (!Array.isArray(vecs) || vecs.length !== inputs.length || !vecs.every((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number' && Number.isFinite(x)))) {
        this.skip(lane);
        return fail(502, 'the embedding lane sent a bad reply', 'lane reply had the wrong vector count', lane.name);
      }
      this.downUntil.delete(lane.name);
      const tokens = j.prompt_eval_count ?? 0;
      const body = { object: 'list', model: lane.model ?? this.o.model, data: vecs.map((v, index) => ({ object: 'embedding', index, embedding: base64 ? Buffer.from(new Float32Array(v as number[]).buffer).toString('base64') : v })), usage: { prompt_tokens: tokens, total_tokens: tokens } };
      const text = JSON.stringify(body);
      auditDoor(tracker, caller, lane.model ?? this.o.model, lane.name, started, input, { result: 'ok', tokensIn: tokens, responseHash: sha(text), responseChars: text.length });
      return new Response(text, { headers: { 'content-type': 'application/json' } });
    }
    return fail(502, 'no embedding lane could serve the request', `every lane refused: ${last}`);
  }
}
