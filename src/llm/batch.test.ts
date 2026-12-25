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

describe('Batcher hardening', () => {
  test('parallel submits cannot pass the cap together', async () => {
    const { b } = mk(0.01, () => Response.json({ id: 'msgbatch_p', processing_status: 'in_progress' }));
    const item = [{ id: 'a', prompt: 'x'.repeat(400), maxTokens: 1000 }]; // worst case about $0.0026 each
    const rs = await Promise.all(Array.from({ length: 8 }, () => b.submit('judge', 'haiku', item)));
    const ok = rs.filter((r) => r.ok).length;
    expect(ok).toBeGreaterThan(0);
    expect(ok).toBeLessThan(8);
  });

  test('a failed submit releases its reservation', async () => {
    const { b, tracker } = mk(50, () => new Response('no', { status: 500 }));
    expect(await b.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }])).toMatchObject({ ok: false, status: 502 });
    expect(tracker.monthSpend(['haiku'], now)).toBe(0);
    const t2 = mk(50, () => { throw new Error('boom'); });
    expect(await t2.b.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }])).toMatchObject({ ok: false, status: 502 });
    expect(t2.tracker.monthSpend(['haiku'], now)).toBe(0);
  });

  test('never sends the key to a results_url off api.anthropic.com', async () => {
    const { b, calls } = mk(50, (u) => (u.endsWith('/batches') ? Response.json({ id: 'msgbatch_h', processing_status: 'in_progress' }) : Response.json({ processing_status: 'ended', results_url: 'https://evil.example/results' })));
    await b.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }]);
    expect(await b.fetch('msgbatch_h')).toMatchObject({ ok: false, status: 502 });
    expect(calls.some((c) => c.includes('evil.example'))).toBe(false);
  });
});

describe('Batcher late and repeated reads', () => {
  const results = () => new Response(JSON.stringify({ custom_id: 'a', result: { type: 'succeeded', message: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1000, output_tokens: 200 } } } }) + '\n');
  const anthropic = (u: string) => {
    if (u.endsWith('/batches')) return Response.json({ id: 'msgbatch_late', processing_status: 'in_progress' });
    if (u.endsWith('/results')) return results();
    return Response.json({ processing_status: 'ended', request_counts: { succeeded: 1 }, results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_late/results' });
  };
  const cost = ((1000 * 1 + 200 * 5) / 1e6) * 0.5;

  test('a first read after 26 hours still returns the texts and records the cost once', async () => {
    let clock = now;
    const tracker = new Tracker({ line: () => {} });
    const fetchImpl = (async (u: string) => anthropic(u)) as unknown as typeof fetch;
    const b = new Batcher({ getKey: () => 'sk-test-key-000000000000', setups: { haiku: setup }, tracker, capUsd: 50, fetchImpl, now: () => clock });
    await b.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }]);
    clock = new Date(now.getTime() + 27 * 3_600_000);
    const done = await b.fetch('msgbatch_late');
    expect(done.ok && done.results?.map((r) => r.text)).toEqual(['hi']);
    expect(tracker.monthSpend(['haiku'], clock)).toBeCloseTo(cost, 8);
    expect(await b.fetch('msgbatch_late')).toMatchObject({ ok: false, status: 409 });
    expect(tracker.monthSpend(['haiku'], clock)).toBeCloseTo(cost, 8);
  });

  test('two reads at once after a restart record the cost once', async () => {
    const { b, tracker } = mk(50, anthropic);
    const hint = { caller: 'judge', provider: 'haiku' as const };
    const rs = await Promise.all([b.fetch('msgbatch_late', hint), b.fetch('msgbatch_late', hint)]);
    expect(rs.filter((r) => r.ok).length).toBe(1);
    expect(tracker.monthSpend(['haiku'], now)).toBeCloseTo(cost, 8);
  });

  test('a submit frees an expired reservation before it checks the cap', async () => {
    let clock = now;
    const tracker = new Tracker({ line: () => {} });
    const fetchImpl = (async (u: string) => anthropic(u)) as unknown as typeof fetch;
    // The worst case of one batch is about $0.0026, so the cap fits one reservation and not two.
    const b = new Batcher({ getKey: () => 'sk-test-key-000000000000', setups: { haiku: setup }, tracker, capUsd: 0.004, fetchImpl, now: () => clock });
    expect((await b.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }])).ok).toBe(true);
    expect(await b.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }])).toMatchObject({ ok: false, status: 429 });
    clock = new Date(now.getTime() + 27 * 3_600_000);
    expect((await b.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }])).ok).toBe(true);
  });
});
