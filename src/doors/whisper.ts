import type { Tracker } from '../llm';
import { createHash } from 'node:crypto';
import { oaiError } from './shared';
import type { Upstream } from './upstream';

/** OpenAI's own limit for this route. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const FORMATS = new Set(['json', 'text', 'verbose_json']);
const FIELDS = new Set(['file', 'model', 'language', 'response_format', 'prompt', 'temperature']);

/**
 * POST /v1/audio/transcriptions (OpenAI shape, multipart). The file goes to the Whisper lane as received, with
 * `model` replaced by the lane's own. The audit holds the audio's hash and byte length, never the audio or the transcript.
 */
export async function handleTranscriptions(req: Request, caller: string, lane: Upstream, tracker: Tracker): Promise<Response> {
  const started = Date.now();
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_AUDIO_BYTES + 100_000) return oaiError(413, 'audio over 25 MB');
  if (!(req.headers.get('content-type') ?? '').startsWith('multipart/form-data')) return oaiError(400, 'body must be multipart/form-data');
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return oaiError(400, 'body is not valid multipart/form-data');
  }
  const unknown = [...form.keys()].filter((k) => !FIELDS.has(k));
  if (unknown.length) return oaiError(400, `unknown field: ${unknown[0]!.slice(0, 40)}`);
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) return oaiError(400, 'file is required');
  if (file.size > MAX_AUDIO_BYTES) return oaiError(413, 'audio over 25 MB');
  const format = form.get('response_format');
  if (format !== null && !(typeof format === 'string' && FORMATS.has(format))) return oaiError(400, `response_format must be one of ${[...FORMATS].join(', ')}`);
  const language = form.get('language');
  if (language !== null && !(typeof language === 'string' && /^[a-z]{2,3}$/.test(language))) return oaiError(400, 'language must be a 2-3 letter code');
  const out = new FormData();
  out.set('file', file, file.name || 'audio');
  out.set('model', lane.model);
  if (typeof format === 'string') out.set('response_format', format);
  if (typeof language === 'string') out.set('language', language);
  const hash = createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex').slice(0, 16);
  // fetch sets the multipart boundary header itself, so no content-type goes here.
  return lane.send('/v1/audio/transcriptions', { body: out }, req, caller, tracker, { hash, chars: file.size }, started);
}
