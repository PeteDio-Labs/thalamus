import { ollamaProvider } from '../llm/providers';
import type { ProviderCall } from '../llm/types';
import { Cortex, needFor, neverSent } from './cortex';

/**
 * The gateway's `ollama` provider when Cortex is on. It walks the planned lanes and moves on only when the
 * failure proves nothing was sent. A timeout or a reset propagates, as it does for every client of this
 * gateway, because the lane may already be running the request.
 */
export function cortexProvider(cortex: Cortex, fetchImpl: typeof fetch = fetch): ProviderCall {
  const busy = new Map<string, number>();
  return async (req, signal) => {
    const chars = req.chat ? JSON.stringify(req.chat.messages).length : req.prompt.length + (req.system?.length ?? 0);
    const need = needFor(chars, req.chat?.numCtx ?? req.numCtx);
    // Refused at once: waiting here would hold one of the gateway's queue slots for the whole image (PET-1209).
    if (req.lane && cortex.imagingOn(req.lane)) throw new Error(`cortex lane ${req.lane.slice(0, 40)} is making an image; try again shortly`);
    if (req.lane && need !== 'coder' && cortex.rendering(req.lane)) throw new Error(`cortex lane ${req.lane.slice(0, 40)} is rendering; unpin the request or try again later`);
    const all = req.lane ? cortex.plan(need).filter((p) => p.lane.id === req.lane) : cortex.plan(need);
    // Same tier first, idle lanes ahead of busy ones within it (the order the pool gave).
    const plan = req.lane ? all : all.map((p, i) => ({ p, i })).sort((a, b) => (a.p.lane.role === b.p.lane.role && cortex.health.get(a.p.lane.id)?.up === cortex.health.get(b.p.lane.id)?.up && cortex.rendering(a.p.lane.id) === cortex.rendering(b.p.lane.id) ? (busy.get(a.p.lane.id) ?? 0) - (busy.get(b.p.lane.id) ?? 0) : 0) || a.i - b.i).map((x) => x.p);
    if (!plan.length) throw new Error(req.lane ? `no cortex lane named ${req.lane.slice(0, 40)} serves a ${need} request` : `no lane serves a ${need} request in ${cortex.mode()} mode`);
    let last: unknown;
    const hops: string[] = [];
    for (const { lane, model } of plan) {
      hops.push(lane.id);
      busy.set(lane.id, (busy.get(lane.id) ?? 0) + 1);
      try {
        const r = await ollamaProvider(lane.url, model, fetchImpl, req.numCtx ?? (need === 'long' ? 32768 : undefined))(req, signal);
        return { ...r, lane: lane.id, model, hops };
      } catch (e) {
        if (!neverSent(e)) throw Object.assign(e instanceof Error ? e : new Error(String(e)), { lane: lane.id, hops });
        last = e;
      } finally {
        // A chat call that failed over to an away lane loads its model again (PET-1382).
        if (need !== 'coder') cortex.served(lane.id);
        busy.set(lane.id, (busy.get(lane.id) ?? 1) - 1);
      }
    }
    throw Object.assign(last instanceof Error ? last : new Error(String(last)), { hops });
  };
}
