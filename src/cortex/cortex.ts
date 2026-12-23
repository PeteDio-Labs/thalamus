/**
 * Cortex: the pool of GPU lanes behind Thalamus (PET-1066).
 *
 * A lane is one Ollama endpoint on one card. Cortex keeps each lane's health, holds one mode for the
 * whole pool, and orders the lanes a request may try:
 *
 *   normal  the boost lane (the laptop) first, then the floor lane (CT 246's 3060 Ti).
 *   coding  the boost lane holds only the coder, so every other request goes to the floor lane.
 *
 * A coder request opens a lease that every later coder request renews. The pool is in coding mode
 * while a coder request runs and until the lease has been idle for `idleMs`. A person can force a mode
 * with `setOverride`. When coding ends, Cortex unloads the coder from the card so the 14B can load.
 *
 * Config is one JSON array in LLM_CORTEX_LANES. With it unset, Cortex is off and the gateway keeps its
 * single Ollama lane.
 */
import { ConfigError } from '../config';

export type Need = 'short' | 'long' | 'coder';
export type Mode = 'normal' | 'coding';
export type Override = Mode | 'auto';

export interface LaneConfig {
  id: string;
  url: string;
  /** `boost` lanes are preferred in normal mode. `floor` lanes always serve. */
  role: 'boost' | 'floor';
  /** The model per need. A lane with no `coder` never serves a coder request. `long` falls back to `short`. */
  models: Partial<Record<Need, string>>;
}

export interface LaneHealth {
  up: boolean;
  /** Epoch ms of the last probe, 0 before the first. */
  at: number;
  ms?: number;
  error?: string;
}

export interface Candidate {
  lane: LaneConfig;
  model: string;
}

export interface CortexOptions {
  idleMs?: number;
  probeMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

const LANE_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

/** Parse LLM_CORTEX_LANES. Anything wrong throws a ConfigError, so a typo cannot quietly turn the pool off. */
export function parseLanes(raw: string): LaneConfig[] {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new ConfigError('LLM_CORTEX_LANES must be JSON');
  }
  if (!Array.isArray(j) || j.length === 0 || j.length > 8) throw new ConfigError('LLM_CORTEX_LANES must be 1-8 lanes');
  const seen = new Set<string>();
  const lanes = j.map((x, i): LaneConfig => {
    const o = x as Record<string, unknown>;
    if (!o || typeof o !== 'object') throw new ConfigError(`lane ${i} must be an object`);
    if (typeof o.id !== 'string' || !LANE_ID.test(o.id)) throw new ConfigError(`lane ${i}: id must match [a-z0-9-], 1-24 chars`);
    if (seen.has(o.id)) throw new ConfigError(`lane ${o.id} is listed twice`);
    seen.add(o.id);
    if (typeof o.url !== 'string' || !/^https?:\/\/[^/\s]+$/.test(o.url.replace(/\/$/, ''))) throw new ConfigError(`lane ${o.id}: url must be http(s)://host[:port]`);
    if (o.role !== 'boost' && o.role !== 'floor') throw new ConfigError(`lane ${o.id}: role must be boost or floor`);
    const models: LaneConfig['models'] = {};
    for (const n of ['short', 'long', 'coder'] as const) {
      const m = (o.models as Record<string, unknown> | undefined)?.[n];
      if (m === undefined) continue;
      if (typeof m !== 'string' || !MODEL.test(m)) throw new ConfigError(`lane ${o.id}: models.${n} is not a model name`);
      models[n] = m;
    }
    if (!models.short && !models.coder) throw new ConfigError(`lane ${o.id}: needs models.short or models.coder`);
    return { id: o.id, url: o.url.replace(/\/$/, ''), role: o.role, models };
  });
  if (!lanes.some((l) => l.role === 'floor' && l.models.short)) throw new ConfigError('LLM_CORTEX_LANES needs a floor lane with models.short, or Reflex has nowhere to go in coding mode');
  return lanes;
}

export class Cortex {
  readonly health = new Map<string, LaneHealth>();
  private leaseUntil = 0;
  private inflight = 0;
  private imaging = 0;
  private imageWaiters = new Set<() => void>();
  private override: { mode: Mode; until: number } | null = null;
  private lastMode: Mode = 'normal';
  private now: () => number;
  private f: typeof fetch;

  constructor(readonly lanes: LaneConfig[], private o: CortexOptions = {}) {
    this.now = o.now ?? Date.now;
    this.f = o.fetchImpl ?? fetch;
    for (const l of lanes) this.health.set(l.id, { up: true, at: 0 });
  }

  get idleMs(): number {
    return this.o.idleMs ?? 600_000;
  }

  /** A coder request is starting. The pool stays in coding mode until it ends and the lease then goes idle. */
  begin(): () => void {
    this.inflight++;
    this.leaseUntil = this.now() + this.idleMs;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.inflight--;
      this.leaseUntil = this.now() + this.idleMs;
    };
  }

  /**
   * An image is starting (PET-1209). The image server shares the boost card, so until it ends every other short or long
   * request goes to the floor lane, and each boost lane is asked to drop its loaded models. The unload is best effort:
   * a lane that does not answer keeps them, and the image then spills. A coder request is not held back. Ollama drops
   * a model only when its running request ends, so this waits up to `waitMs` for the lane to report none loaded.
   */
  async beginImage(waitMs = 30_000, pollMs = 500): Promise<() => void> {
    this.imaging++;
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      this.imaging--;
      if (this.imaging === 0) for (const wake of [...this.imageWaiters]) wake();
    };
    await Promise.all(this.lanes.filter((l) => l.role === 'boost').map((l) => this.unloadAll(l.url, Date.now() + waitMs, pollMs)));
    return release;
  }

  private async unloadAll(url: string, until: number, pollMs: number): Promise<void> {
    try {
      for (let asked = false; ; asked = true) {
        const ps = await this.f(`${url}/api/ps`, { signal: AbortSignal.timeout(5000) });
        if (!ps.ok) return;
        const { models = [] } = (await ps.json()) as { models?: Array<{ name?: unknown }> };
        if (!models.length || (asked && Date.now() >= until)) return;
        for (const m of models) {
          if (typeof m.name !== 'string') continue;
          await this.f(`${url}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: m.name, keep_alive: 0 }), signal: AbortSignal.timeout(5000) }).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    } catch {
      // The lane is off or slow: the image goes ahead.
    }
  }

  /** A request pinned to the boost card waits here while an image holds it, up to the request's own deadline. */
  async cardFree(laneId: string, signal?: AbortSignal): Promise<void> {
    if (this.imaging === 0 || !this.lanes.some((l) => l.id === laneId && l.role === 'boost')) return;
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        this.imageWaiters.delete(done);
        signal?.removeEventListener('abort', gone);
        resolve();
      };
      const gone = () => {
        this.imageWaiters.delete(done);
        reject(signal!.reason);
      };
      if (signal?.aborted) return reject(signal.reason);
      this.imageWaiters.add(done);
      signal?.addEventListener('abort', gone, { once: true });
    });
  }

  get coderInflight(): number {
    return this.inflight;
  }

  setOverride(mode: Override, minutes = 60): void {
    this.override = mode === 'auto' ? null : { mode, until: this.now() + minutes * 60_000 };
  }

  mode(): Mode {
    const t = this.now();
    if (this.override && this.override.until > t) return this.override.mode;
    return this.inflight > 0 || this.leaseUntil > t ? 'coding' : 'normal';
  }

  /** The lanes a request of this need may try, best first. Lanes that are down come after the ones that are up. */
  plan(need: Need): Candidate[] {
    const coding = this.mode() === 'coding';
    const pick = (l: LaneConfig): string | undefined => (need === 'coder' ? l.models.coder : need === 'long' ? (l.models.long ?? l.models.short) : l.models.short);
    let pool = this.lanes.filter((l) => pick(l));
    if (need !== 'coder' && (coding || this.imaging > 0)) pool = pool.filter((l) => l.role === 'floor');
    const rank = (l: LaneConfig) => (this.health.get(l.id)?.up === false ? 2 : 0) + (l.role === 'boost' ? 0 : 1);
    return pool
      .map((l, i) => ({ l, i }))
      .sort((a, b) => rank(a.l) - rank(b.l) || a.i - b.i)
      .map(({ l }) => ({ lane: l, model: pick(l)! }));
  }

  async probe(): Promise<void> {
    await Promise.all(
      this.lanes.map(async (l) => {
        const t = Date.now();
        try {
          const r = await this.f(`${l.url}/api/version`, { signal: AbortSignal.timeout(2500) });
          this.health.set(l.id, { up: r.ok, at: this.now(), ms: Date.now() - t, ...(r.ok ? {} : { error: `answered ${r.status}` }) });
        } catch (e) {
          this.health.set(l.id, { up: false, at: this.now(), error: (e as Error).message.slice(0, 120) });
        }
      }),
    );
  }

  /** When coding ends, ask each lane that holds a coder to drop it, so the next 14B request loads at once. */
  async tick(): Promise<void> {
    const m = this.mode();
    // A forced `normal` can arrive while a coder request runs. Unloading then would drop a model that is serving it.
    if (this.lastMode === 'coding' && m === 'normal' && this.inflight === 0) {
      const results = await Promise.all(
        this.lanes
          .filter((l) => l.models.coder)
          .map((l) => this.f(`${l.url}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: l.models.coder, keep_alive: 0 }), signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false)),
      );
      // A failed unload is retried on the next tick, so a lane that was down does not keep the coder loaded.
      if (results.some((ok) => !ok)) return;
    }
    if (m === 'normal' && this.inflight > 0) return;
    this.lastMode = m;
  }

  start(): () => void {
    const every = this.o.probeMs ?? 15_000;
    void this.probe();
    const t = setInterval(() => void this.probe().then(() => this.tick()), every);
    return () => clearInterval(t);
  }

  status() {
    const t = this.now();
    return {
      mode: this.mode(),
      imaging: this.imaging,
      coderInflight: this.inflight,
      leaseEndsAt: this.leaseUntil > t ? new Date(this.leaseUntil).toISOString() : null,
      override: this.override && this.override.until > t ? { mode: this.override.mode, until: new Date(this.override.until).toISOString() } : null,
      idleMs: this.idleMs,
      lanes: this.lanes.map((l) => ({ ...l, health: this.health.get(l.id) })),
    };
  }
}

const NEVER_SENT = /ConnectionRefused|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|FailedToOpenSocket|Unable to connect/i;

/** True only when the failure proves the request never left, so trying the next lane cannot run it twice. A timeout is not one. */
export function neverSent(e: unknown): boolean {
  const x = e as { code?: string; name?: string; message?: string };
  if (x?.name === 'AbortError' || x?.name === 'TimeoutError') return false;
  return NEVER_SENT.test(`${x?.code ?? ''} ${x?.message ?? ''}`);
}

/** Which model a request needs. A prompt over about 6,000 tokens, or a numCtx over 8K, wants the long-context lane. */
export function needFor(promptChars: number, numCtx?: number): Need {
  return (numCtx ?? 0) > 8192 || promptChars / 3 > 6000 ? 'long' : 'short';
}
