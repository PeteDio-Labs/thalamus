import { createHash, timingSafeEqual } from 'node:crypto';
import type { Tracker } from '../llm';
import { callId } from '../llm/tracker';
import type { CallRecord } from '../llm/types';
import { Cortex, neverSent } from './cortex';

export interface CoderAuth {
  /** Caller name by bearer token, from LLM_CODER_TOKENS (`name=token,name2=token2`). Empty refuses every request. */
  tokens: Map<string, string>;
}

const MAX_BODY = 2_000_000;
const MAX_INFLIGHT = 2;
const CALLER = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Parse LLM_CODER_TOKENS. A malformed entry is skipped and counted, never used. */
export function parseCoderTokens(raw: string | undefined): { auth: CoderAuth; skipped: number } {
  const tokens = new Map<string, string>();
  let skipped = 0;
  for (const part of (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const name = part.slice(0, i);
    const tok = part.slice(i + 1);
    if (i < 1 || !CALLER.test(name) || tok.length < 24) skipped++;
    else tokens.set(tok, name);
  }
  return { auth: { tokens }, skipped };
}

function callerFor(req: Request, auth: CoderAuth): string | null {
  const got = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!got) return null;
  let found: string | null = null;
  // Compare against every token, so the time taken does not say which one matched.
  for (const [tok, name] of auth.tokens) {
    if (tok.length === got.length && timingSafeEqual(Buffer.from(tok), Buffer.from(got))) found = name;
  }
  return found;
}

/**
 * POST /v1/chat/completions: the OpenAI-shaped door for coding CLIs such as Qwen Code. It forwards to the
 * coder lane's own OpenAI-compatible endpoint, streaming included, and writes one audit record per call.
 * The caller cannot pick the model or the lane: Cortex picks both. Every request opens or renews the coding
 * lease, so Reflex and Pulse traffic moves to the floor lane while the coder holds the boost card.
 */
export async function handleCompletions(req: Request, cortex: Cortex, tracker: Tracker, auth: CoderAuth, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const caller = callerFor(req, auth);
  if (!caller) return Response.json({ error: { message: 'unauthorized', type: 'invalid_request_error' } }, { status: 401 });
  const raw = await req.text();
  if (Buffer.byteLength(raw) > MAX_BODY) return Response.json({ error: { message: 'body over 2 MB', type: 'invalid_request_error' } }, { status: 413 });
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return Response.json({ error: { message: 'body must be JSON', type: 'invalid_request_error' } }, { status: 400 });
  }
  if (!b || typeof b !== 'object' || Array.isArray(b) || !Array.isArray(b.messages) || b.messages.length === 0) {
    return Response.json({ error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' } }, { status: 400 });
  }
  const stream = b.stream === true;
  const plan = cortex.plan('coder');
  const target = plan[0];
  const at = new Date();
  const base = {
    id: callId(caller, crypto.randomUUID()),
    at: at.toISOString(),
    caller,
    provider: 'ollama' as const,
    promptHash: createHash('sha256').update(raw).digest('hex').slice(0, 16),
    promptChars: raw.length,
  };
  const record = (r: Partial<CallRecord> & Pick<CallRecord, 'result'>, model = target?.model ?? 'none', responseHash = '', responseChars = 0) =>
    tracker.record({ ...base, model, lane: target?.lane.id, responseHash, responseChars, tokensIn: 0, tokensOut: 0, costUsd: 0, queueMs: 0, latencyMs: 0, ...r });
  if (!target) {
    record({ result: 'error', error: 'no lane holds a coder model' });
    return Response.json({ error: { message: 'no coder lane is configured', type: 'server_error' } }, { status: 503 });
  }
  if (cortex.health.get(target.lane.id)?.up === false) {
    record({ result: 'error', error: `lane ${target.lane.id} is down` });
    return Response.json({ error: { message: `the coder lane (${target.lane.id}) is down: the laptop is off, asleep, on battery or signed out`, type: 'server_error' } }, { status: 503 });
  }
  if (cortex.coderInflight >= MAX_INFLIGHT) {
    record({ result: 'queue_full', error: `${MAX_INFLIGHT} coder requests already run` });
    return Response.json({ error: { message: 'too many coder requests in flight', type: 'rate_limit_error' } }, { status: 429 });
  }
  const end = cortex.begin();
  const started = Date.now();
  const body = JSON.stringify({ ...b, model: target.model, ...(stream ? { stream_options: { ...(b.stream_options as object | undefined), include_usage: true } } : {}) });
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${target.lane.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: req.signal });
  } catch (e) {
    end();
    record({ result: 'error', latencyMs: Date.now() - started, error: `${neverSent(e) ? 'lane unreachable: ' : ''}${(e as Error).message.slice(0, 160)}` });
    return Response.json({ error: { message: 'the coder lane did not answer', type: 'server_error' } }, { status: 502 });
  }
  const usageOf = (j: { usage?: { prompt_tokens?: number; completion_tokens?: number } } | undefined) => ({ tokensIn: j?.usage?.prompt_tokens ?? 0, tokensOut: j?.usage?.completion_tokens ?? 0 });
  if (!upstream.ok || !stream) {
    const text = await upstream.text().catch(() => '');
    end();
    let j: { usage?: { prompt_tokens?: number; completion_tokens?: number } } | undefined;
    try {
      j = JSON.parse(text);
    } catch {
      /* the lane's error body is not JSON */
    }
    if (upstream.ok) record({ result: 'ok', latencyMs: Date.now() - started, ...usageOf(j) }, target.model, createHash('sha256').update(text).digest('hex').slice(0, 16), text.length);
    else record({ result: 'error', latencyMs: Date.now() - started, error: `lane answered ${upstream.status}` });
    return new Response(text, { status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' } });
  }
  // A stream passes through untouched. A copy of each line feeds the audit: the hash of the whole stream and the final usage chunk.
  const hash = createHash('sha256');
  let chars = 0;
  let usage: ReturnType<typeof usageOf> = { tokensIn: 0, tokensOut: 0 };
  let tail = '';
  const dec = new TextDecoder();
  const tap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      hash.update(chunk);
      chars += chunk.length;
      tail += dec.decode(chunk, { stream: true });
      const lines = tail.split('\n');
      tail = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.startsWith('data:') || !l.includes('"usage"')) continue;
        try {
          const u = usageOf(JSON.parse(l.slice(5)));
          if (u.tokensIn || u.tokensOut) usage = u;
        } catch {
          /* a partial or non-JSON line carries no usage */
        }
      }
      ctl.enqueue(chunk);
    },
    flush() {
      end();
      record({ result: 'ok', latencyMs: Date.now() - started, ...usage }, target.model, hash.digest('hex').slice(0, 16), chars);
    },
    // A client that hangs up cancels the stream. The lease still ends and the call is still recorded.
    cancel() {
      end();
      record({ result: 'error', latencyMs: Date.now() - started, error: 'the client closed the stream' }, target.model, hash.digest('hex').slice(0, 16), chars);
    },
  } as Transformer<Uint8Array, Uint8Array>);
  return new Response(upstream.body!.pipeThrough(tap), { status: 200, headers: { 'content-type': upstream.headers.get('content-type') ?? 'text/event-stream', 'cache-control': 'no-cache' } });
}
