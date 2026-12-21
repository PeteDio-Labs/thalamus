import type { ProviderCall } from './types';
import { ollamaProvider } from './providers';

export interface Lane {
  /** A short name for logs, such as `3060ti`. */
  name: string;
  url: string;
  model: string;
}

/**
 * Reads `LLM_OLLAMA_LANES`: comma-separated `name=url` or `name=url|model`. A lane without a model uses
 * `defaultModel`. Returns an empty list when the value is blank or any entry is malformed, so the
 * caller falls back to the single `LLM_OLLAMA_URL` lane instead of running a half-read pool.
 */
export function parseLanes(raw: string | undefined, defaultModel: string): Lane[] {
  if (!raw?.trim()) return [];
  const lanes: Lane[] = [];
  for (const part of raw.split(',')) {
    const m = /^\s*([\w.-]+)=(https?:\/\/[^|\s]+)(?:\|([^\s|]+))?\s*$/.exec(part);
    if (!m) return [];
    lanes.push({ name: m[1]!, url: m[2]!.replace(/\/$/, ''), model: m[3] ?? defaultModel });
  }
  return new Set(lanes.map((l) => l.name)).size === lanes.length ? lanes : [];
}

const REFUSED = ['ConnectionRefused', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'FailedToOpenSocket'];

/**
 * A connection that failed before Ollama read the request. Only these move on to the next lane. A reset or a
 * close can happen after the request went out, so they are not here, and a bare TypeError is not either.
 * Node's fetch hides the code under `cause`, Bun's carries it on the error.
 */
export function neverSent(e: unknown): boolean {
  if (!(e instanceof Error) || e.name === 'AbortError') return false;
  const code = (e as { code?: string }).code ?? ((e as { cause?: { code?: string } }).cause?.code ?? '');
  return REFUSED.includes(code);
}

export interface PoolOptions {
  /** How long a lane that refused a connection is skipped. */
  downMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Round robin across Ollama lanes. Each call takes the next lane in turn that is idle and not marked
 * down. If every healthy lane is busy it still takes the next one in turn and waits there. A lane that
 * refuses the connection is marked down for `downMs` and the call moves to the next lane. A timeout,
 * a reset or an HTTP error does not move on, because the request may have run.
 * A request that names a `lane` runs on that lane only and never moves on. Pinned calls to one lane may overlap, on purpose, so a benchmark can measure parallel throughput. A lane carries its own model, so a small card can run a smaller model than the default.
 */
export class OllamaPool {
  private next = 0;
  private busy = new Map<string, number>();
  private downUntil = new Map<string, number>();
  private calls: Map<string, ProviderCall>;
  constructor(readonly lanes: Lane[], private o: PoolOptions = {}) {
    this.calls = new Map(lanes.map((l) => [l.name, ollamaProvider(l.url, l.model, o.fetchImpl ?? fetch)]));
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  health(): Array<{ lane: string; model: string; down: boolean; inflight: number }> {
    return this.lanes.map((l) => ({ lane: l.name, model: l.model, down: (this.downUntil.get(l.name) ?? 0) > this.now(), inflight: this.busy.get(l.name) ?? 0 }));
  }

  /** Lanes in the order this call should try them: idle healthy first, then busy healthy, then down ones as a last resort. */
  private order(pinned?: string): Lane[] {
    if (pinned) {
      const lane = this.lanes.find((l) => l.name === pinned);
      if (!lane) throw new Error(`no ollama lane named ${pinned.slice(0, 40)}`);
      return [lane];
    }
    const n = this.lanes.length;
    const rotated = Array.from({ length: n }, (_, i) => this.lanes[(this.next + i) % n]!);
    this.next = (this.next + 1) % n;
    const up = rotated.filter((l) => (this.downUntil.get(l.name) ?? 0) <= this.now());
    const idle = up.filter((l) => !(this.busy.get(l.name) ?? 0));
    const rest = rotated.filter((l) => !up.includes(l));
    return [...idle, ...up.filter((l) => !idle.includes(l)), ...rest];
  }

  call: ProviderCall = async (req, signal) => {
    let last: unknown;
    const hops: string[] = [];
    for (const lane of this.order(req.lane)) {
      hops.push(lane.name);
      this.busy.set(lane.name, (this.busy.get(lane.name) ?? 0) + 1);
      try {
        const r = await this.calls.get(lane.name)!(req, signal);
        this.downUntil.delete(lane.name);
        return { ...r, lane: lane.name, hops };
      } catch (e) {
        if (!neverSent(e) || signal.aborted) throw Object.assign(e instanceof Error ? e : new Error(String(e)), { lane: lane.name, hops });
        this.downUntil.set(lane.name, this.now() + (this.o.downMs ?? 30_000));
        last = e;
      } finally {
        this.busy.set(lane.name, (this.busy.get(lane.name) ?? 1) - 1);
      }
    }
    const reason = (last as Error | undefined)?.message?.slice(0, 120) ?? 'none';
    throw Object.assign(new Error(req.lane ? `ollama lane ${req.lane.slice(0, 40)} refused the connection: ${reason}` : `every ollama lane refused the connection: ${reason}`), { hops });
  };
}
