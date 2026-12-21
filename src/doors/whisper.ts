import type { Tracker } from '../llm';
import { createHash } from 'node:crypto';
import { BodyError, auditDoor, oaiError, readCapped } from './shared';
import type { Upstream } from './upstream';

/** OpenAI's own limit for this route. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const FORMATS = new Set(['json', 'text', 'verbose_json']);
const FIELDS = new Set(['file', 'model', 'language', 'response_format', 'prompt', 'temperature']);
const PROMPT_MAX = 1_000;

/**
 * POST /v1/audio/transcriptions (OpenAI shape, multipart). The file goes to the Whisper lane as received, with
 * `model` replaced by the lane's own. The audit holds the audio's hash and byte length, never the audio or the transcript.
 */
export async function handleTranscriptions(req: Request, caller: string, lane: Upstream, tracker: Tracker): Promise<Response> {
  const started = Date.now();
  return lane.guard(caller, tracker, started, async () => {
  const none = { hash: '', chars: 0 };
  const bad = (message: string, status = 400) => {
    auditDoor(tracker, caller, lane.model, 'door', started, none, { result: 'error', error: message });
    return oaiError(status, message);
  };
  const type = req.headers.get('content-type') ?? '';
  if (!type.startsWith('multipart/form-data')) return bad('body must be multipart/form-data');
  // The cap counts bytes as they arrive, so a chunked upload cannot grow past it before the check.
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(req, MAX_AUDIO_BYTES + 100_000, 60_000);
  } catch (e) {
    if (e instanceof BodyError) return bad(e.message, e.status);
    throw e;
  }
  let form: FormData;
  try {
    form = await new Response(new Blob([bytes.buffer as ArrayBuffer]), { headers: { 'content-type': type } }).formData();
  } catch {
    return bad('body is not valid multipart/form-data');
  }
  const unknown = [...form.keys()].filter((k) => !FIELDS.has(k));
  if (unknown.length) return bad(`unknown field: ${unknown[0]!.slice(0, 40)}`);
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) return bad('file is required');
  if (file.size > MAX_AUDIO_BYTES) return bad('audio over 25 MB', 413);
  const format = form.get('response_format');
  if (format !== null && !(typeof format === 'string' && FORMATS.has(format))) return bad(`response_format must be one of ${[...FORMATS].join(', ')}`);
  const language = form.get('language');
  if (language !== null && !(typeof language === 'string' && /^[a-z]{2,3}$/.test(language))) return bad('language must be a 2-3 letter code');
  const prompt = form.get('prompt');
  if (prompt !== null && !(typeof prompt === 'string' && prompt.length <= PROMPT_MAX)) return bad(`prompt must be a string of up to ${PROMPT_MAX} chars`);
  const temp = form.get('temperature');
  if (temp !== null && !(typeof temp === 'string' && /^(0|1)(\.\d{1,3})?$/.test(temp) && Number(temp) <= 1)) return bad('temperature must be 0 to 1');
  const out = new FormData();
  if (typeof prompt === 'string') out.set('prompt', prompt);
  if (typeof temp === 'string') out.set('temperature', temp);
  out.set('file', file, file.name || 'audio');
  out.set('model', lane.model);
  if (typeof format === 'string') out.set('response_format', format);
  if (typeof language === 'string') out.set('language', language);
  const hash = createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex').slice(0, 16);
  // fetch sets the multipart boundary header itself, so no content-type goes here.
  return lane.send('/v1/audio/transcriptions', { body: out }, req, caller, tracker, { hash, chars: file.size }, started, (text, type) => validTranscript(typeof format === 'string' ? format : 'json', text, type));
  });
}

/** A `text` reply is plain text. The JSON formats must parse and carry a `text` string, so an HTML error page is a lane fault. */
function validTranscript(format: string, text: string, type: string): boolean {
  if (format === 'text') return !type.includes('html');
  try {
    return typeof (JSON.parse(text) as { text?: unknown }).text === 'string';
  } catch {
    return false;
  }
}
