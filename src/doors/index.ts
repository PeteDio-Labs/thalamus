import type { Cortex } from '../cortex/cortex';
import type { Tracker } from '../llm';
import { EmbeddingsDoor } from './embeddings';
import { handleImages } from './images';
import { doorCaller, oaiError, parseDoorLanes, parseDoorTokens } from './shared';
import { Upstream } from './upstream';
import { handleTranscriptions } from './whisper';

export interface Doors {
  tokens: Map<string, string>;
  embeddings?: EmbeddingsDoor;
  images?: Upstream;
  whisper?: Upstream;
}

/** Thrown when the door settings are malformed. The caller turns it into a startup refusal. */
export class DoorConfigError extends Error {}

/** A blank setting uses the default. A set but invalid one stops startup. */
const num = (v: string | undefined, d: number, name = 'a timeout'): number => {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new DoorConfigError(`${name} must be a positive number`);
  return n;
};

/**
 * Builds the model doors from the environment. A door exists only when its setting is present, and no door
 * answers without LLM_DOOR_TOKENS. A malformed value stops startup, because a half-read list would route wrong.
 *
 * LLM_DOOR_TOKENS    name=token,... (tokens 24+ chars), one per caller
 * LLM_EMBED_LANES    name=url[|model],... Ollama servers for /v1/embeddings, in failover order; LLM_EMBED_MODEL names the one model (qwen3-embedding:0.6b)
 * LLM_IMAGE_URL      base URL of an OpenAI-shaped image server; LLM_IMAGE_MODEL names its model; LLM_IMAGE_TOKEN is the optional bearer it needs
 * LLM_WHISPER_URL    base URL of an OpenAI-shaped Whisper server; LLM_WHISPER_MODEL names its model; LLM_WHISPER_TOKEN is the optional bearer it needs
 */
export function loadDoors(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): Doors {
  const { tokens, skipped } = parseDoorTokens(env.LLM_DOOR_TOKENS);
  if (skipped) throw new DoorConfigError(`LLM_DOOR_TOKENS has ${skipped} malformed or repeated entries (each must be name=token with a token of 24 or more characters)`);
  const doors: Doors = { tokens };
  const lanes = parseDoorLanes(env.LLM_EMBED_LANES);
  if (lanes === null) throw new DoorConfigError('LLM_EMBED_LANES is malformed (use name=url or name=url|model, names unique)');
  const models = new Set(lanes.map((l) => l.model ?? (env.LLM_EMBED_MODEL || 'qwen3-embedding:0.6b')));
  if (models.size > 1) throw new DoorConfigError('LLM_EMBED_LANES names more than one model: every lane must serve the same one, or an index mixes vector spaces');
  if (lanes.length) doors.embeddings = new EmbeddingsDoor({ lanes, model: env.LLM_EMBED_MODEL || 'qwen3-embedding:0.6b', timeoutMs: num(env.LLM_EMBED_TIMEOUT_MS, 30_000, 'LLM_EMBED_TIMEOUT_MS'), fetchImpl });
  const url = (name: string): string | undefined => {
    const v = env[name]?.trim();
    if (!v) return undefined;
    if (!/^https?:\/\/[^\s]+$/.test(v)) throw new DoorConfigError(`${name} must be an http or https URL`);
    return v;
  };
  const imageUrl = url('LLM_IMAGE_URL');
  if (imageUrl) doors.images = new Upstream({ url: imageUrl, model: env.LLM_IMAGE_MODEL || 'image', timeoutMs: num(env.LLM_IMAGE_TIMEOUT_MS, 300_000, 'LLM_IMAGE_TIMEOUT_MS'), maxInflight: 1, token: env.LLM_IMAGE_TOKEN?.trim() || undefined, fetchImpl });
  const whisperUrl = url('LLM_WHISPER_URL');
  if (whisperUrl) doors.whisper = new Upstream({ url: whisperUrl, model: env.LLM_WHISPER_MODEL || 'whisper-1', timeoutMs: num(env.LLM_WHISPER_TIMEOUT_MS, 120_000, 'LLM_WHISPER_TIMEOUT_MS'), maxInflight: 2, token: env.LLM_WHISPER_TOKEN?.trim() || undefined, fetchImpl });
  if (!tokens.size && (doors.embeddings || doors.images || doors.whisper)) throw new DoorConfigError('a door is configured but LLM_DOOR_TOKENS is empty');
  return doors;
}

/** Routes a request to a door. Returns null when the path is no door's, so the app goes on to its other routes. */
export async function handleDoor(req: Request, pathname: string, doors: Doors, tracker: Tracker, cortex?: Cortex): Promise<Response | null> {
  const door = pathname === '/v1/embeddings' ? doors.embeddings : pathname === '/v1/images/generations' ? doors.images : pathname === '/v1/audio/transcriptions' ? doors.whisper : undefined;
  if (!door) return null;
  // A 405 or 401 reply reaches no model, so it writes no audit record. The caller log is for calls that got past auth.
  if (req.method !== 'POST') return oaiError(405, 'use POST');
  const caller = doorCaller(req, doors.tokens);
  if (!caller) return oaiError(401, 'unauthorized');
  if (door === doors.embeddings) return doors.embeddings!.handle(req, caller, tracker);
  if (door === doors.images) return handleImages(req, caller, doors.images!, tracker, cortex);
  return handleTranscriptions(req, caller, doors.whisper!, tracker);
}
