import { describe, expect, test } from 'bun:test';
import { parseCallerTokens } from '../callers';
import { createApp } from '../app';
import { Batcher, Gateway, Tracker, callId, type ProviderSetup } from './index';

const setup: ProviderSetup = { model: 'claude-haiku-5-5', call: async () => ({ text: '', tokensIn: 0, tokensOut: 0 }), concurrency: 1, usdPerMTokIn: 1, usdPerMTokOut: 5, timeoutMs: 1000 };
const anthropic = (async (u: string) => {
  if (u.endsWith('/batches')) return Response.json({ id: 'msgbatch_own', processing_status: 'in_progress' });
  if (u.endsWith('/results')) return new Response(JSON.stringify({ custom_id: 'a', result: { type: 'succeeded', message: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1000, output_tokens: 200 } } } }) + '\n');
  return Response.json({ processing_status: 'ended', request_counts: { succeeded: 1 }, results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_own/results' });
}) as unknown as typeof fetch;
const mkBatcher = (tracker: Tracker) => new Batcher({ getKey: () => 'sk-test-key-000000000000', setups: { haiku: setup }, tracker, capUsd: 50, fetchImpl: anthropic });

describe('batch owner', () => {
  const T1 = 'a'.repeat(40);
  const T2 = 'b'.repeat(40);
  const SHARED = 's'.repeat(40);
  const verifier = { verify: async () => null } as never;

  test('only the owner reads a batch', async () => {
    const tracker = new Tracker({ line: () => {} });
    const batcher = mkBatcher(tracker);
    const app = createApp({ verifier, llm: { gateway: new Gateway({ tracker, hostedMonthlyCapUsd: 100, providers: {} }), tracker, askToken: SHARED, capUsd: 100, callers: parseCallerTokens(`judge=${T1},other=${T2}`), batcher } });
    await batcher.submit('judge', 'haiku', [{ id: 'a', prompt: 'p' }]);
    const get = (token: string) => app(new Request('http://x/v1/batch/msgbatch_own', { headers: { authorization: `Bearer ${token}` } }));
    expect((await get(T2)).status).toBe(404);
    expect((await get(SHARED)).status).toBe(404);
    expect((await get(T1)).status).toBe(200);
  });

  test('a read after a restart does not add a restored cost again', async () => {
    const at = new Date();
    const lines: string[] = [];
    const before = new Tracker({ line: (l) => lines.push(l) });
    const hint = { caller: 'judge', provider: 'haiku' as const };
    await mkBatcher(before).fetch('msgbatch_own', hint);
    const spent = before.monthSpend(['haiku'], at);
    expect(spent).toBeGreaterThan(0);

    const loki = (async () => Response.json({ data: { result: [{ values: lines.map((l) => ['0', l]) }] } })) as unknown as typeof fetch;
    const after = new Tracker({ line: () => {}, lokiQueryUrl: 'http://loki/q', fetchImpl: loki });
    await after.restoreSpend(at);
    expect(after.wasRestored(callId('judge', 'msgbatch_own:a'))).toBe(true);
    const r = await mkBatcher(after).fetch('msgbatch_own', hint);
    expect(r.ok && r.results?.map((x) => x.text)).toEqual(['hi']);
    expect(after.monthSpend(['haiku'], at)).toBeCloseTo(spent, 8);
  });

  test('after a restart, a batch charged before keeps its owner and is not charged under another name', async () => {
    const at = new Date();
    const lines: string[] = [];
    await mkBatcher(new Tracker({ line: (l) => lines.push(l) })).fetch('msgbatch_own', { caller: 'judge', provider: 'haiku' });
    const loki = (async () => Response.json({ data: { result: [{ values: lines.map((l) => ['0', l]) }] } })) as unknown as typeof fetch;
    const tracker = new Tracker({ line: () => {}, lokiQueryUrl: 'http://loki/q', fetchImpl: loki });
    await tracker.restoreSpend(at);
    const spent = tracker.monthSpend(['haiku'], at);
    const batcher = mkBatcher(tracker);
    const other = await batcher.fetch('msgbatch_own', { caller: 'other', provider: 'haiku' }, (o) => o === 'other');
    expect(other).toMatchObject({ ok: false, status: 404 });
    expect((await batcher.fetch('msgbatch_own', { caller: 'judge-alias', provider: 'haiku' })).ok).toBe(true);
    expect(tracker.monthSpend(['haiku'], at)).toBeCloseTo(spent, 8);
  });
});
