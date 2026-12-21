import { describe, expect, test } from 'bun:test';
import { Batcher, Tracker, type ProviderSetup } from './index';

const setup: ProviderSetup = { model: 'claude-haiku-5-5', call: async () => ({ text: '', tokensIn: 0, tokensOut: 0 }), concurrency: 1, usdPerMTokIn: 1, usdPerMTokOut: 5, timeoutMs: 1000 };
const now = new Date('2026-12-21T00:00:00Z');

function mk(cap: number, handler: (u: string, init?: RequestInit) => Response) {
  const tracker = new Tracker({ line: () => {} });
  const calls: string[] = [];
  const fetchImpl = (async (u: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${u}`);
    return handler(u, init);
  }) as unknown as typeof fetch;
  return { tracker, calls, b: new Batcher({ getKey: () => 'sk-test-key-000000000000', setups: { haiku: setup }, tracker, capUsd: cap, fetchImpl, now: () => now }) };
}

describe('Batcher', () => {
  test('refuses a batch whose worst case passes the cap, and sends nothing', async () => {
    const { b, calls } = mk(0.001, () => Response.json({}));
    const r = await b.submit('judge', 'haiku', [{ id: 'a', prompt: 'x'.repeat(4000), maxTokens: 1000 }]);
    expect(r).toMatchObject({ ok: false, status: 429 });
    expect(calls.length).toBe(0);
  });

  test('reserves on submit, then records half price once on read and releases the reservation', async () => {
    const { b, tracker } = mk(50, (u) => {
      if (u.endsWith('/batches')) return Response.json({ id: 'msgbatch_1', processing_status: 'in_progress' });
      if (u.endsWith('/results')) return new Response(JSON.stringify({ custom_id: 'a', result: { type: 'succeeded', message: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1000, output_tokens: 200 } } } }) + '\n' + JSON.stringify({ custom_id: 'b', result: { type: 'errored', error: { message: 'bad' } } }) + '\n');
      return Response.json({ processing_status: 'ended', request_counts: { succeeded: 1, errored: 1 }, results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/results' });
    });
    const sub = await b.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }, { id: 'b', prompt: 'q' }]);
    expect(sub).toMatchObject({ ok: true, batchId: 'msgbatch_1' });
    expect(tracker.monthSpend(['haiku'], now)).toBeGreaterThan(0); // the reservation
    const done = await b.fetch('msgbatch_1');
    expect(done.ok && done.results?.map((r) => [r.id, r.ok])).toEqual([['a', true], ['b', false]]);
    expect(tracker.monthSpend(['haiku'], now)).toBeCloseTo(((1000 * 1 + 200 * 5) / 1e6) * 0.5, 8);
    expect(await b.fetch('msgbatch_1')).toMatchObject({ ok: false, status: 409 });
  });

  test('an unknown batch needs caller and provider', async () => {
    const { b } = mk(50, () => Response.json({ processing_status: 'in_progress' }));
    expect(await b.fetch('msgbatch_x')).toMatchObject({ ok: false, status: 404 });
    expect(await b.fetch('msgbatch_x', { caller: 'judge', provider: 'haiku' })).toMatchObject({ ok: true, processing: 'in_progress' });
  });
});
