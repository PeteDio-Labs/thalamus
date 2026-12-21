import { createHash, timingSafeEqual } from 'node:crypto';
import type { Tracker } from '../llm';
import { callId, sha } from '../llm/tracker';
import type { CallRecord } from '../llm/types';

const CALLER = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * Parse LLM_DOOR_TOKENS (`name=token,name2=token2`), the per-caller bearers for the model doors.
 * A malformed entry is counted, never used, so the caller can refuse to start.
 */
export function parseDoorTokens(raw: string | undefined): { tokens: Map<string, string>; skipped: number } {
  const tokens = new Map<string, string>();
  let skipped = 0;
  for (const part of (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const name = part.slice(0, i);
    const tok = part.slice(i + 1);
    if (i < 1 || !CALLER.test(name) || tok.length < 24 || tokens.has(tok) || [...tokens.values()].includes(name)) skipped++;
    else tokens.set(tok, name);
  }
  return { tokens, skipped };
}

/** The caller name for a request's bearer, or null. It compares every token so timing does not say which matched. */
export function doorCaller(req: Request, tokens: Map<string, string>): string | null {
  const got = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!got) return null;
  const g = createHash('sha256').update(got).digest();
  let found: string | null = null;
  for (const [tok, name] of tokens) if (timingSafeEqual(createHash('sha256').update(tok).digest(), g)) found = name;
  return found;
}

export const oaiError = (status: number, message: string, type = 'invalid_request_error'): Response => Response.json({ error: { message, type } }, { status });

/** Writes one audit record for a door call. The record never holds the input or the output, only hashes and lengths. */
export function auditDoor(tracker: Tracker, caller: string, model: string, lane: string | undefined, started: number, input: { hash: string; chars: number }, out: Partial<CallRecord> & Pick<CallRecord, 'result'>): void {
  tracker.record({
    id: callId(caller, crypto.randomUUID()),
    at: new Date(started).toISOString(),
    caller,
    provider: 'ollama',
    model,
    ...(lane ? { lane } : {}),
    promptHash: input.hash,
    promptChars: input.chars,
    responseHash: '',
    responseChars: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    queueMs: 0,
    latencyMs: Date.now() - started,
    ...out,
  });
}

export { sha };

/** A lane entry from an env list: `name=url` or `name=url|model`. */
export interface DoorLane {
  name: string;
  url: string;
  model?: string;
}

/** Parse `name=url[|model]` entries. Any malformed or duplicate entry returns null, so the caller refuses to start on a half-read list. */
export function parseDoorLanes(raw: string | undefined): DoorLane[] | null {
  const lanes: DoorLane[] = [];
  for (const part of (raw ?? '').split(',').filter((s) => s.trim())) {
    const m = /^\s*([\w.-]+)=(https?:\/\/[^|\s]+)(?:\|([^\s|]+))?\s*$/.exec(part);
    if (!m) return null;
    lanes.push({ name: m[1]!, url: m[2]!.replace(/\/$/, ''), ...(m[3] ? { model: m[3] } : {}) });
  }
  return new Set(lanes.map((l) => l.name)).size === lanes.length ? lanes : null;
}

/** Reads a request body up to `max` bytes. Returns null once the body passes the cap, so an oversized upload is never held whole. */
export async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let n = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
