import type { Tracker } from '../llm';
import { oaiError, sha } from './shared';
import type { Upstream } from './upstream';

const MAX_BODY = 20_000;
const SIZES = new Set(['512x512', '768x768', '1024x1024']);
const FIELDS = new Set(['model', 'prompt', 'n', 'size', 'response_format', 'quality', 'style', 'user']);

/**
 * POST /v1/images/generations (OpenAI shape). One image per call, returned as base64 PNG data, because the
 * lane is one GPU and a caller cannot ask for a batch. Unknown fields are refused. The upstream is any server
 * that speaks this route, so the choice of image model stays a deploy setting, not code.
 */
export async function handleImages(req: Request, caller: string, lane: Upstream, tracker: Tracker): Promise<Response> {
  const started = Date.now();
  const raw = await req.text();
  const bad = (message: string) => oaiError(400, message);
  if (Buffer.byteLength(raw) > MAX_BODY) return oaiError(413, 'body over 20 KB');
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return bad('body must be JSON');
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return bad('body must be an object');
  const unknown = Object.keys(b).filter((k) => !FIELDS.has(k));
  if (unknown.length) return bad(`unknown field: ${unknown[0]!.slice(0, 40)}`);
  if (typeof b.prompt !== 'string' || !b.prompt.trim() || b.prompt.length > 4_000) return bad('prompt must be 1-4000 chars');
  if (b.n !== undefined && b.n !== 1) return bad('n must be 1');
  if (b.size !== undefined && !(typeof b.size === 'string' && SIZES.has(b.size))) return bad(`size must be one of ${[...SIZES].join(', ')}`);
  if (b.response_format !== undefined && b.response_format !== 'b64_json') return bad('response_format must be b64_json');
  const body = JSON.stringify({ prompt: b.prompt, n: 1, size: b.size ?? '1024x1024', response_format: 'b64_json', model: lane.model });
  // The audit counts the reply as its decoded size would be unhelpful; it records the JSON length and a hash.
  return lane.send('/v1/images/generations', { body, headers: { 'content-type': 'application/json' } }, req, caller, tracker, { hash: sha(raw), chars: raw.length }, started);
}
