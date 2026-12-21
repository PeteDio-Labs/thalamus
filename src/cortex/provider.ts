import { ollamaProvider } from '../llm/providers';
import type { ProviderCall } from '../llm/types';
import { Cortex, needFor, neverSent } from './cortex';

/**
 * The gateway's `ollama` provider when Cortex is on. It walks the planned lanes and moves on only when the
 * failure proves nothing was sent. A timeout or a reset propagates, as it does for every client of this
 * gateway, because the lane may already be running the request.
 */
export function cortexProvider(cortex: Cortex, fetchImpl: typeof fetch = fetch): ProviderCall {
  return async (req, signal) => {
    const chars = req.chat ? JSON.stringify(req.chat.messages).length : req.prompt.length + (req.system?.length ?? 0);
    const need = needFor(chars, req.chat?.numCtx);
    const plan = req.lane ? cortex.plan(need).filter((p) => p.lane.id === req.lane) : cortex.plan(need);
    if (!plan.length) throw new Error(req.lane ? `no cortex lane named ${req.lane.slice(0, 40)} serves a ${need} request` : `no lane serves a ${need} request in ${cortex.mode()} mode`);
    let last: unknown;
    for (const { lane, model } of plan) {
      try {
        const r = await ollamaProvider(lane.url, model, fetchImpl, req.numCtx ?? (need === 'long' ? 32768 : undefined))(req, signal);
        return { ...r, lane: lane.id, model };
      } catch (e) {
        if (!neverSent(e)) throw e;
        last = e;
      }
    }
    throw last;
  };
}
