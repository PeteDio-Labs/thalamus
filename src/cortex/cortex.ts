/**
 * Cortex: the pool of GPU lanes behind Thalamus (PET-1066).
 *
 * A lane is one Ollama endpoint on one card. Cortex keeps each lane's health, holds one mode for the
 * whole pool, and orders the lanes a request may try:
 *
 *   normal  the boost lane (the laptop) first, then the floor lane (CT 246's 3060 Ti).
 *   coding  the boost lane holds only the coder, so every other request goes to the floor lane.
 *
 * A `last` lane comes after every floor lane in both modes, so it serves only when they all refuse.
 *
 * A coder request opens a lease that every later coder request renews. The pool is in coding mode
 * while a coder request runs and until the lease has been idle for `idleMs`. A person can force a mode
 * with `setOverride`. When coding ends, Cortex unloads the coder from the card so the 14B can load.
 *
 * A render job may hold a lane (PET-1383). Every `probeMs` Cortex reads the lane ids the job holds from
 * LLM_RENDER_STATUS_URL, takes them out of short and long requests, and unloads their chat models so the
 * renderer gets the card. Only lanes named in LLM_RENDER_LANES can be held, and one floor lane is never
 * among them, so Qwen always has a card. If no lane outside the hold is up, the held lanes serve anyway.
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
  /** `boost` lanes are preferred in normal mode. `floor` lanes always serve. A `last` lane serves only when the others can't. */
  role: 'boost' | 'floor' | 'last';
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
  /** How often `lend` asks whether the renderer has left the card. */
  lendPollMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  render?: RenderConfig;
}

export interface RenderConfig {
  /**
   * Answers `{"holds": ["laneId", ...]}` while a render job runs. It may add `"away": ["laneId", ...]` while a
   * test runs on a card (PET-1382): that lane leaves the chat lanes like a held one, but keeps its models.
   */
  statusUrl: string;
  /** The only lanes a render may hold. */
  lanes: string[];
}

/** A hold ends this long after the last good read, so a renderer that vanishes gives its cards back. */
const HOLD_TTL_MS = 60_000;

/** Render mode (PET-1383 follow-up) ends itself after this long with no card rendering. */
export const RENDER_IDLE_MS = 15 * 60_000;
/** And after this long with no answer from the renderer. */
export const RENDER_LOST_MS = 5 * 60_000;
/** A card lent back for a `now` call stays lent this long after the last one, so a burst pays one model load. */
export const LEND_IDLE_MS = 3 * 60_000;
/** How long a `now` call waits for the renderer to stop on the card. */
const LEND_WAIT_MS = 30_000;

/** Parse LLM_RENDER_STATUS_URL and LLM_RENDER_LANES. Both unset is off. One alone, or lanes that would leave Qwen no card, stops startup. */
export function parseRender(url: string | undefined, raw: string | undefined, lanes: LaneConfig[]): RenderConfig | undefined {
  const statusUrl = url?.trim() ?? '';
  const ids = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!statusUrl && !ids.length) return undefined;
  if (!statusUrl || !ids.length) throw new ConfigError('LLM_RENDER_STATUS_URL and LLM_RENDER_LANES go together');
  if (!/^https?:\/\/\S+$/.test(statusUrl)) throw new ConfigError('LLM_RENDER_STATUS_URL must be an http(s) URL');
  const unknown = ids.find((id) => !lanes.some((l) => l.id === id));
  if (unknown !== undefined) throw new ConfigError(`LLM_RENDER_LANES names no Cortex lane: ${unknown.slice(0, 40)}`);
  if (!lanes.some((l) => l.role === 'floor' && l.models.short && !ids.includes(l.id))) throw new ConfigError('LLM_RENDER_LANES must leave one floor lane with models.short for Qwen');
  return { statusUrl, lanes: ids };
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
    if (o.role !== 'boost' && o.role !== 'floor' && o.role !== 'last') throw new ConfigError(`lane ${o.id}: role must be boost, floor or last`);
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

/** Calls the gateway runs at once. A `last` lane adds none: the extra call would stack on the floor lanes. */
export const cortexSlots = (lanes: LaneConfig[]): number => lanes.filter((l) => l.role !== 'last').length;

export class Cortex {
  readonly health = new Map<string, LaneHealth>();
  private leaseUntil = 0;
  private inflight = 0;
  private imaging = 0;
  private holds = new Set<string>();
  /** The held lanes that a test asked for, not a render. Cortex unloads each once, as it goes away. */
  private away = new Set<string>();
  /** The away lanes already emptied. A skipped or failed unload stays out, so the next read tries again. */
  private emptied = new Set<string>();
  private holdsUntil = 0;
  /** Render mode: a person gave every card to the renderer until this time. In memory, so a restart ends it. */
  private allUntil = 0;
  private allBusyAt = 0;
  private progress: string | undefined;
  private spareRefused = false;
  /** The mode is over and the relay has not yet given the cards back. No renewal goes out meanwhile. */
  private ending = false;
  /** The latest time the relay may still honor a renewal. */
  private relayLeaseUntil = 0;
  /** `now` calls on the lent card, and how long it stays lent after them. */
  private lentCalls = 0;
  private lentUntil = 0;
  private lentFree = '';
  /** Renewals and cancels reach the relay one at a time, in the order they were asked for. */
  private telling: Promise<unknown> = Promise.resolve();
  private allHeardAt = 0;
  /** Set by the runtime: a hold that ends frees slots, and calls already waiting must start. */
  onSlots?: () => void;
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
  async beginImage(waitMs = 10_000, pollMs = 500): Promise<() => void> {
    this.imaging++;
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      this.imaging--;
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

  /** True while an image holds this lane's card. A request pinned there is refused rather than queued behind the image. */
  imagingOn(laneId: string): boolean {
    return this.imaging > 0 && this.lanes.some((l) => l.id === laneId && l.role === 'boost');
  }

  /** The lanes a render holds now. Empty once the last good read is too old. */
  held(): Set<string> {
    if (this.renderingAll()) return new Set(this.lanes.map((l) => l.id).filter((id) => id !== this.lent() || id !== this.lentFree));
    return this.holdsUntil > this.now() ? this.holds : new Set();
  }

  /** True when a request pinned to this lane must be refused because a render holds its card. */
  rendering(laneId: string): boolean {
    return this.held().has(laneId);
  }

  /** True from the start until the cards are free again, so no local call runs beside the renderer. */
  renderingAll(): boolean {
    return this.allUntil !== 0;
  }

  /** The card lent back to Qwen, or "" for none. It is the one a normal render leaves alone. */
  private lent(): string {
    if (!this.renderingAll() || this.ending || (!this.lentCalls && this.lentUntil <= this.now())) return '';
    return this.lanes.find((l) => !this.o.render?.lanes.includes(l.id) && l.models.short)?.id ?? '';
  }

  /**
   * Take one card out of the render for a call that cannot wait. Resolves once the renderer has left it, with the
   * lane to pin and the call to make when done. Null when there is no card to lend or the renderer keeps it.
   */
  async lend(): Promise<{ lane: string; done: () => void } | null> {
    const render = this.o.render;
    if (!render) return null;
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      this.lentCalls--;
      this.lentUntil = this.now() + LEND_IDLE_MS;
    };
    this.lentCalls++;
    const lane = this.lent();
    if (!lane) {
      this.lentCalls--;
      return null;
    }
    if ((await this.tellRenderer(2)) === 'ok') {
      for (const until = this.now() + LEND_WAIT_MS; this.lentFree !== lane && this.now() <= until && this.lent() === lane; ) {
        const r = await this.f(render.statusUrl, { redirect: 'error', signal: AbortSignal.timeout(2500) }).catch(() => null);
        const holds = r?.ok ? ((await r.json().catch(() => null)) as { holds?: unknown } | null)?.holds : null;
        if (Array.isArray(holds) && !holds.includes(lane)) this.lentFree = lane;
        else await new Promise((res) => setTimeout(res, this.o.lendPollMs ?? 2000));
      }
    }
    if (this.lentFree !== lane || this.lent() !== lane) {
      release();
      this.lentUntil = 0;
      return null;
    }
    this.onSlots?.();
    return { lane, done: release };
  }

  /** Give every card to the renderer for up to `minutes`. False when no renderer is configured. */
  async renderAll(minutes: number): Promise<boolean> {
    if (!this.o.render) return false;
    const t = this.now();
    this.allUntil = t + minutes * 60_000;
    this.allBusyAt = this.allHeardAt = t;
    this.ending = false;
    this.lentUntil = 0;
    this.lentFree = '';
    // A coding override would keep the coder model on a card the render needs.
    this.override = null;
    this.progress = undefined;
    await this.readHolds();
    return true;
  }

  async endRenderAll(): Promise<void> {
    if (!this.allUntil) return;
    this.ending = true;
    const answer = await this.tellRenderer(0);
    // A new render mode may have started meanwhile. A cancel the relay did not take waits for the last renewal to lapse.
    if (!this.ending || (answer !== 'ok' && this.now() < this.relayLeaseUntil)) return;
    this.allUntil = 0;
    this.ending = false;
    this.onSlots?.();
  }

  /** The renderer lets a spare card (the one that stays on Qwen) take frames only while this is renewed. */
  private tellRenderer(minutes: number): Promise<'ok' | 'refused' | 'none'> {
    const send = async () => {
      // A renewal that waited behind a cancel is out of date.
      if (!this.o.render || (minutes && (this.ending || !this.allUntil))) return 'ok' as const;
      const lent = minutes ? this.lent() : '';
      if (minutes && !lent) this.lentFree = ''; // the renderer may take the card back from here on
      const r = await this.f(new URL(`/all?minutes=${minutes}${lent ? `&lend=${lent}` : ''}`, this.o.render.statusUrl).toString(), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500) }).catch(() => null);
      // A relay that answers no means the spare card never joins, so the status says it.
      if (r) this.spareRefused = !r.ok;
      // No answer may still mean the renewal arrived.
      if (minutes && (!r || r.ok)) this.relayLeaseUntil = this.now() + minutes * 60_000;
      return !r ? ('none' as const) : r.ok ? ('ok' as const) : ('refused' as const);
    };
    const sent = this.telling.then(send, send);
    this.telling = sent;
    return sent;
  }

  /** A chat request ran on this lane, so an away lane needs emptying again. */
  served(laneId: string): void {
    this.emptied.delete(laneId);
  }

  /**
   * Read which lanes the renderer wants, then drop the chat models on those cards. Ollama unloads a model only after its
   * running request ends, so a call in flight finishes first. Other models on the card, such as the embedder, stay.
   * A failed read changes nothing, and the last holds expire on their own.
   */
  async readHolds(): Promise<void> {
    await this.pollRenderer();
    // Judged after the read, so a card that started since the last one counts.
    if (this.allUntil && (this.ending || this.now() >= this.allUntil || this.now() - this.allHeardAt > RENDER_LOST_MS || this.now() - this.allBusyAt > RENDER_IDLE_MS)) await this.endRenderAll();
  }

  private async pollRenderer(): Promise<void> {
    const render = this.o.render;
    if (!render) return;
    if (this.renderingAll()) {
      if (!this.ending && this.now() < this.allUntil) await this.tellRenderer(2);
      // Every chat model goes, with no free card kept back: calls wait or go hosted while this is on.
      if (!this.lent()) this.lentFree = '';
      await Promise.all(this.lanes.filter((l) => l.id !== this.lent()).map((l) => this.unloadChat(l).catch(() => false)));
    }
    try {
      const r = await this.f(render.statusUrl, { redirect: 'error', signal: AbortSignal.timeout(2500) });
      if (!r.ok) return;
      const { holds, away, progress } = (await r.json()) as { holds?: unknown; away?: unknown; progress?: unknown };
      if (!Array.isArray(holds)) return;
      this.allHeardAt = this.now();
      // A card that checks in and renders nothing is not busy, so finished frames are what count where the relay says.
      if (typeof progress === 'string' ? progress !== '' && progress !== this.progress : holds.length) this.allBusyAt = this.now();
      if (typeof progress === 'string') this.progress = progress;
      this.away = new Set(Array.isArray(away) ? render.lanes.filter((id) => away.includes(id)) : []);
      this.holds = new Set(render.lanes.filter((id) => holds.includes(id) || this.away.has(id)));
      // After an expired hold the lane has served chat again, so it needs emptying again.
      if (this.holdsUntil <= this.now()) this.emptied.clear();
      this.holdsUntil = this.now() + HOLD_TTL_MS;
    } catch {
      return; // No renderer is listening, which is the normal state.
    }
    // With no free card up, the held lanes are serving Qwen: unloading them would force a cold load every 15 s.
    // "Free" means a lane this mode would use for chat, so a boost lane does not count during a coding lease.
    const free = this.plan('short').some((c) => !this.holds.has(c.lane.id) && this.health.get(c.lane.id)?.up !== false);
    // A test loads its own models on an away lane, so the lane is emptied once, before the test starts, and then left alone.
    this.emptied = new Set([...this.emptied].filter((id) => this.away.has(id)));
    if (!free) return;
    await Promise.all(
      this.lanes
        .filter((l) => this.holds.has(l.id) && !this.emptied.has(l.id))
        .map(async (l) => {
          if ((await this.unloadChat(l)) && this.away.has(l.id)) this.emptied.add(l.id);
        }),
    );
  }

  /** True once the lane has been asked to drop every chat model it reported. */
  private async unloadChat(lane: LaneConfig): Promise<boolean> {
    try {
      const ps = await this.f(`${lane.url}/api/ps`, { signal: AbortSignal.timeout(5000) });
      if (!ps.ok) return false;
      const { models = [] } = (await ps.json()) as { models?: Array<{ name?: unknown }> };
      let done = true;
      for (const m of models) {
        // Read after the await: a coder request wins over a render, so the coder stays while one runs (a forced
        // `normal` does not end it) or its lease is open.
        const coding = this.inflight > 0 || (!this.renderingAll() && this.mode() === 'coding'); // render mode ends an idle lease
        const chat = [lane.models.short, lane.models.long, coding ? undefined : lane.models.coder];
        if (typeof m.name !== 'string' || !chat.includes(m.name)) continue;
        const r = await this.f(`${lane.url}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: m.name, keep_alive: 0 }), signal: AbortSignal.timeout(5000) });
        done &&= r.ok;
      }
      return done;
    } catch {
      return false; // The lane is off or slow: the next read tries again.
    }
  }

  /** Calls the gateway runs at once. While lanes are held, the rest wait in the priority queue, before their deadline starts. */
  slots(): number {
    const held = this.held();
    return Math.max(1, cortexSlots(this.lanes.filter((l) => !held.has(l.id))));
  }

  /** True while a render holds a boost card, which the image server shares. */
  boostRendering(): boolean {
    return this.lanes.some((l) => l.role === 'boost' && this.rendering(l.id));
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
    if (need !== 'coder' && (coding || this.imaging > 0)) pool = pool.filter((l) => l.role !== 'boost');
    // A coder request is not held back. For the rest, a held lane comes after every free lane that is up, so it serves only as a failover.
    const held = need === 'coder' ? new Set<string>() : this.held();
    const tier = { boost: 0, floor: 1, last: 2 };
    const rank = (l: LaneConfig) => (this.health.get(l.id)?.up === false ? 8 : 0) + (held.has(l.id) ? 4 : 0) + tier[l.role];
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
          .filter((l) => l.models.coder && !(this.held().has(l.id) && this.away.has(l.id)))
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
    const holds = () => this.readHolds().then(() => this.onSlots?.());
    // A restart forgets a render mode the relay may still honor. Local work waits until the relay has let go.
    if (this.o.render) {
      this.allUntil = 1;
      this.ending = true;
      this.relayLeaseUntil = this.now() + 2 * 60_000;
      void this.endRenderAll();
    }
    void this.probe().then(holds);
    const t = setInterval(() => void this.probe().then(() => this.tick()).then(holds), every);
    return () => clearInterval(t);
  }

  /**
   * The render as a person asks about it (PET-1389): the mode, the held cards and the relay's job, read from the relay
   * now. A relay that does not answer is `unreachable`, never an empty job.
   */
  async renderView() {
    const s = this.status();
    // A card away for a test is held from Qwen but draws no frame.
    const view = { renderMode: s.renderAllUntil !== null, renderAllUntil: s.renderAllUntil, cards: s.renderHolds.filter((id) => !s.away.includes(id)) };
    if (!this.o.render) return { ...view, relay: 'none' as const, job: null };
    try {
      const r = await this.f(this.o.render.statusUrl, { redirect: 'error', signal: AbortSignal.timeout(2500) });
      if (!r.ok) return { ...view, relay: 'unreachable' as const, job: null };
      const body = (await r.json()) as { job?: unknown };
      // An older relay sends no `job` at all. That is unknown, not "no job".
      if (!('job' in body)) return { ...view, relay: 'old' as const, job: null };
      return { ...view, relay: 'ok' as const, job: renderJob(body.job) };
    } catch {
      return { ...view, relay: 'unreachable' as const, job: null };
    }
  }

  status() {
    const t = this.now();
    return {
      mode: this.mode(),
      imaging: this.imaging,
      renderHolds: [...this.held()],
      renderAllUntil: this.renderingAll() && !this.ending ? new Date(this.allUntil).toISOString() : null,
      renderSpareRefused: this.renderingAll() && this.spareRefused,
      away: [...this.held()].filter((id) => this.away.has(id)),
      coderInflight: this.inflight,
      leaseEndsAt: this.leaseUntil > t ? new Date(this.leaseUntil).toISOString() : null,
      override: this.override && this.override.until > t ? { mode: this.override.mode, until: new Date(this.override.until).toISOString() } : null,
      idleMs: this.idleMs,
      lanes: this.lanes.map((l) => ({ ...l, health: this.health.get(l.id) })),
    };
  }
}

export interface RenderJob {
  id: string;
  done: number;
  total: number;
  secondsLeft?: number;
}

/** The relay's job, or null when it holds none or is an older relay that does not say. */
function renderJob(j: unknown): RenderJob | null {
  const x = (j ?? {}) as Partial<Record<keyof RenderJob, unknown>>;
  if (typeof x.id !== 'string' || typeof x.done !== 'number' || typeof x.total !== 'number') return null;
  return { id: x.id, done: x.done, total: x.total, ...(typeof x.secondsLeft === 'number' ? { secondsLeft: x.secondsLeft } : {}) };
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
