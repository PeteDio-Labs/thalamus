import type { Cortex } from '../cortex/cortex';
import type { Tracker } from '../llm';
import { BodyError, auditDoor, oaiError, readCapped, sha } from './shared';
import type { Upstream } from './upstream';

const MAX_BODY = 20_000;
const SIZES = new Set(['512x512', '768x768', '1024x1024']);
// quality, style and user are accepted for client compatibility and ignored: the lane has one fixed setup.
const FIELDS = new Set(['model', 'prompt', 'n', 'size', 'response_format', 'quality', 'style', 'user']);

/**
 * POST /v1/images/generations (OpenAI shape). One image per call, returned as base64 PNG data, because the
 * lane is one GPU and a caller cannot ask for a batch. Unknown fields are refused. The upstream is any server
 * that speaks this route, so the choice of image model stays a deploy setting, not code.
 */
export async function handleImages(req: Request, caller: string, lane: Upstream, tracker: Tracker, cortex?: Cortex): Promise<Response> {
  const started = Date.now();
  return lane.guard(caller, tracker, started, async () => {
  let input = { hash: '', chars: 0 };
  const bad = (message: string, status = 400) => {
    auditDoor(tracker, caller, lane.model, 'door', started, input, { result: 'error', error: message });
    return oaiError(status, message);
  };
  let raw: string;
  try {
    const bytes = await readCapped(req, MAX_BODY);
    raw = new TextDecoder().decode(bytes);
    input = { hash: sha(raw), chars: bytes.length };
  } catch (e) {
    if (e instanceof BodyError) return bad(e.message, e.status);
    throw e;
  }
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
  // The image server shares the boost card, so it cannot start while a render holds that card.
  if (cortex?.boostRendering()) return bad('the image card is rendering; try again later', 503);
  const release = await cortex?.beginImage();
  try {
    return await lane.send('/v1/images/generations', { body, headers: { 'content-type': 'application/json' } }, req, caller, tracker, input, started, validImage);
  } finally {
    release?.();
  }
  });
}

/** A usable reply is JSON with one non-empty base64 image. Anything else, such as an HTML error page, is a lane fault. */
function validImage(text: string, type: string): boolean {
  if (!type.includes('json')) return false;
  try {
    const j = JSON.parse(text) as { data?: Array<{ b64_json?: unknown }> };
    return Array.isArray(j.data) && j.data.length === 1 && typeof j.data[0]?.b64_json === 'string' && j.data[0].b64_json.length > 0;
  } catch {
    return false;
  }
}
