import { describe, expect, test } from 'bun:test';
import { Gateway, Tracker, costUsd, type ProviderSetup } from './index';
import { UsageError } from './types';

const setup = (call: ProviderSetup['call'], over: Partial<ProviderSetup> = {}): ProviderSetup => ({
  model: 'm', call, concurrency: 1, usdPerMTokIn: 1, usdPerMTokOut: 5, timeoutMs: 1000, ...over,
});
const mk = (providers: ConstructorParameters<typeof Gateway>[0]['providers'], cap = 100) => {
  const lines: string[] = [];
  const tracker = new Tracker({ line: (s) => lines.push(s) });
  return { g: new Gateway({ providers, tracker, hostedMonthlyCapUsd: cap }), tracker, lines };
};

describe('gateway', () => {
  test('records an ok call with hashes, tokens and cost, and no text', async () => {
    const { g, lines } = mk({ haiku: setup(async () => ({ text: 'answer', tokensIn: 1_000_000, tokensOut: 100_000 })) });
    const r = await g.ask({ caller: 't', provider: 'haiku', prompt: 'secret prompt' });
    expect(r.ok).toBe(true);
    expect(r.record.costUsd).toBeCloseTo(1.5);
    expect(lines[0]).not.toContain('secret prompt');
    expect(lines[0]).not.toContain('"answer"');
    expect(r.record.promptHash).toHaveLength(16);
  });

  test('refuses haiku past the monthly cap and records the refusal', async () => {
    const { g, tracker } = mk({ haiku: setup(async () => ({ text: 'x', tokensIn: 1_000_000, tokensOut: 0 })) }, 1);
    expect((await g.ask({ caller: 't', provider: 'haiku', prompt: 'a' })).ok).toBe(true);
    const blocked = await g.ask({ caller: 't', provider: 'haiku', prompt: 'b' });
    expect(blocked.record.result).toBe('budget_blocked');
    expect(tracker.calls().map((c) => c.result)).toEqual(['budget_blocked', 'ok']);
  });

  test('same request id gives the same record id, and a replay is not counted twice', async () => {
    const { g, tracker } = mk({ ollama: setup(async () => ({ text: 'x', tokensIn: 1, tokensOut: 1 })) });
    await g.ask({ caller: 't', provider: 'ollama', prompt: 'p', requestId: 'r1' });
    await g.ask({ caller: 't', provider: 'ollama', prompt: 'p', requestId: 'r1' });
    expect(tracker.calls()).toHaveLength(1);
  });

  test("a request's own deadline replaces the provider's", async () => {
    const { g } = mk({ ollama: setup(async (_r, signal) => { await Bun.sleep(60); if (signal.aborted) throw new Error("aborted"); return { text: "x", tokensIn: 1, tokensOut: 1 }; }, { timeoutMs: 20 }) });
    expect((await g.ask({ caller: "c", provider: "ollama", prompt: "p" })).record.result).toBe("timeout");
    expect((await g.ask({ caller: "c", provider: "ollama", prompt: "p", timeoutMs: 1000 })).ok).toBe(true);
  });

  test('timeout and error become records, not throws', async () => {
    const { g } = mk({
      ollama: setup((_r, signal) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))), { timeoutMs: 20 }),
      haiku: setup(async () => { throw new Error('boom'); }),
    });
    expect((await g.ask({ caller: 't', provider: 'ollama', prompt: 'p' })).record.result).toBe('timeout');
    expect((await g.ask({ caller: 't', provider: 'haiku', prompt: 'p' })).record.result).toBe('error');
  });

  test('queue runs lower priority number first and caps concurrency', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { g } = mk({ ollama: setup(async (req) => { order.push(req.prompt); if (req.prompt === 'first') await gate; return { text: 'x', tokensIn: 0, tokensOut: 0 }; }) });
    const a = g.ask({ caller: 't', provider: 'ollama', prompt: 'first' });
    const b = g.ask({ caller: 't', provider: 'ollama', prompt: 'low', priority: 9 });
    const c = g.ask({ caller: 't', provider: 'ollama', prompt: 'urgent', priority: 0 });
    release();
    await Promise.all([a, b, c]);
    expect(order).toEqual(['first', 'urgent', 'low']);
  });

  test('unconfigured provider is an error record', async () => {
    const { g } = mk({});
    expect((await g.ask({ caller: 't', provider: 'haiku', prompt: 'p' })).record.result).toBe('error');
  });
});

describe('hosted lanes', () => {
  test('one monthly cap covers haiku, sonnet and opus together', async () => {
    const one = async () => ({ text: 'x', tokensIn: 1_000_000, tokensOut: 0 });
    const { g } = mk({ haiku: setup(one), sonnet: setup(one), opus: setup(one) }, 2);
    expect((await g.ask({ caller: 't', provider: 'haiku', prompt: 'a' })).ok).toBe(true);
    expect((await g.ask({ caller: 't', provider: 'sonnet', prompt: 'b' })).ok).toBe(true);
    expect((await g.ask({ caller: 't', provider: 'opus', prompt: 'c' })).record.result).toBe('budget_blocked');
  });
  test('the local lane is never blocked by the hosted cap', async () => {
    const { g } = mk({ haiku: setup(async () => ({ text: 'x', tokensIn: 1_000_000, tokensOut: 0 })), ollama: setup(async () => ({ text: 'y', tokensIn: 1, tokensOut: 1 }), { usdPerMTokIn: 0, usdPerMTokOut: 0 }) }, 1);
    await g.ask({ caller: 't', provider: 'haiku', prompt: 'a' });
    expect((await g.ask({ caller: 't', provider: 'ollama', prompt: 'b' })).ok).toBe(true);
  });
  test('Haiku 5.5 prices: $0.10 and $0.50 up to 100K prompt tokens, $0.50 and $2.50 above', () => {
    const s = setup(async () => ({ text: '', tokensIn: 0, tokensOut: 0 }), { usdPerMTokIn: 0.1, usdPerMTokOut: 0.5, longPrompt: { tokens: 100_000, usdPerMTokIn: 0.5, usdPerMTokOut: 2.5 } });
    expect(costUsd(s, 100_000, 100_000)).toBeCloseTo(0.01 + 0.05, 6);
    expect(costUsd(s, 100_001, 100_000)).toBeCloseTo(0.0500005 + 0.25, 6);
  });
});

describe('chat requests', () => {
  test('a chat request on haiku is refused as an error record', async () => {
    const { g } = mk({ haiku: setup(async () => ({ text: 'x', tokensIn: 0, tokensOut: 0 })) });
    const r = await g.ask({ caller: 't', provider: 'haiku', prompt: '', chat: { messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.record.result).toBe('error');
  });
  test('the prompt hash covers the whole chat, so two chats differ', async () => {
    const { g } = mk({ ollama: setup(async () => ({ text: 'x', tokensIn: 1, tokensOut: 1 })) });
    const a = await g.ask({ caller: 't', provider: 'ollama', prompt: '', chat: { messages: [{ role: 'user', content: 'a' }] } });
    const b = await g.ask({ caller: 't', provider: 'ollama', prompt: '', chat: { messages: [{ role: 'user', content: 'b' }] } });
    expect(a.record.promptHash).not.toBe(b.record.promptHash);
  });

  test('hosted spend survives more than 2000 ollama records evicting the ring', async () => {
    const tracker = new Tracker({ line: () => {}, ringSize: 5 });
    const g = new Gateway({ tracker, hostedMonthlyCapUsd: 1, providers: { haiku: setup(async () => ({ text: 'x', tokensIn: 1_000_000, tokensOut: 0 })), ollama: setup(async () => ({ text: 'x', tokensIn: 1, tokensOut: 1 }), { usdPerMTokIn: 0, usdPerMTokOut: 0 }) } });
    await g.ask({ caller: 't', provider: 'haiku', prompt: 'a' });
    for (let i = 0; i < 20; i++) await g.ask({ caller: 't', provider: 'ollama', prompt: String(i) });
    expect((await g.ask({ caller: 't', provider: 'haiku', prompt: 'b' })).record.result).toBe('budget_blocked');
  });

  test('queued requests recheck the cap when they run', async () => {
    const { g } = mk({ haiku: setup(async () => ({ text: 'x', tokensIn: 1_000_000, tokensOut: 0 })) }, 1);
    const rs = await Promise.all([1, 2, 3].map((n) => g.ask({ caller: 't', provider: 'haiku', prompt: String(n) })));
    expect(rs.map((r) => r.record.result)).toEqual(['ok', 'budget_blocked', 'budget_blocked']);
  });

  test('a provider error that billed tokens records the cost', async () => {
    const { g } = mk({ haiku: setup(async () => { throw new UsageError('max_tokens', 1_000_000, 0); }) });
    const r = await g.ask({ caller: 't', provider: 'haiku', prompt: 'a' });
    expect(r.record.result).toBe('error');
    expect(r.record.costUsd).toBeCloseTo(1);
  });

  test('reusing one requestId cannot dodge the cap', async () => {
    const { g } = mk({ haiku: setup(async () => ({ text: 'x', tokensIn: 1_000_000, tokensOut: 0 })) }, 1.5);
    const r = [];
    for (let i = 0; i < 3; i++) r.push((await g.ask({ caller: 't', provider: 'haiku', prompt: 'a', requestId: 'same' })).record.result);
    expect(r).toEqual(['ok', 'ok', 'budget_blocked']);
  });

  test('a hosted timeout charges the worst case', async () => {
    const { g } = mk({ haiku: setup((_r, signal) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))), { timeoutMs: 20 }) });
    const r = await g.ask({ caller: 't', provider: 'haiku', prompt: 'x'.repeat(400), maxTokens: 1000 });
    expect(r.record.result).toBe('timeout');
    expect(r.record.tokensOut).toBe(1000);
    expect(r.record.costUsd).toBeGreaterThan(0);
  });

  test('prices cache reads at 10% and writes at 125% of the input rate', () => {
    const s = setup(async () => ({ text: 'x', tokensIn: 0, tokensOut: 0 }), { usdPerMTokIn: 1, usdPerMTokOut: 5 });
    expect(costUsd(s, 0, 0, 1_000_000, 0)).toBeCloseTo(0.1, 6);
    expect(costUsd(s, 0, 0, 0, 1_000_000)).toBeCloseTo(1.25, 6);
    expect(costUsd(s, 1_000_000, 0)).toBeCloseTo(1, 6);
  });

  test('a lane pin is refused when the provider has no such lane, and on hosted providers', async () => {
    const { g } = mk({ ollama: setup(async () => ({ text: 'x', tokensIn: 1, tokensOut: 1 }), { lanes: ['a'] }), haiku: setup(async () => ({ text: 'x', tokensIn: 1, tokensOut: 1 })) });
    expect((await g.ask({ caller: 't', provider: 'ollama', prompt: 'p', lane: 'zz' })).record.error).toContain('no ollama lane named zz');
    expect((await g.ask({ caller: 't', provider: 'ollama', prompt: 'p', lane: 'a' })).ok).toBe(true);
    expect((await g.ask({ caller: 't', provider: 'haiku', prompt: 'p', lane: 'a' })).record.error).toContain('ollama only');
  });
});

describe('restoreSpend', () => {
  const rec = (at: string, provider: string, costUsd: number) => JSON.stringify({ event: 'llm_call', at, provider, costUsd });
  const now = new Date('2026-12-21T00:00:00Z');
  test('adds this month back from Loki and ignores last month and bad lines', async () => {
    const fetchImpl = (async (u: URL | string) => {
      expect(String(u)).toContain("/loki/api/v1/query_range");
      expect(decodeURIComponent(String(u))).toContain("haiku|sonnet|opus");
      return Response.json({ data: { result: [{ values: [['1', rec('2026-12-03T00:00:00Z', 'sonnet', 1.5)], ['2', rec('2026-11-30T00:00:00Z', 'sonnet', 9)], ['3', 'junk'], ['4', rec('2026-12-04T00:00:00Z', 'haiku', 0.25)]] }] } });
    }) as unknown as typeof fetch;
    const t = new Tracker({ lokiUrl: 'http://loki/loki/api/v1/push', line: () => {}, fetchImpl });
    expect(await t.restoreSpend(now)).toMatchObject({ ok: true, examined: 4 });
    expect(t.monthSpend(['haiku', 'sonnet'], now)).toBeCloseTo(1.75);
  });
  test('reports why it read nothing', async () => {
    const t = new Tracker({ lokiUrl: 'http://loki/loki/api/v1/push', line: () => {}, fetchImpl: (async () => new Response('x', { status: 500 })) as unknown as typeof fetch });
    expect(await t.restoreSpend()).toMatchObject({ ok: false, error: 'loki answered 500' });
    expect(await new Tracker({ line: () => {} }).restoreSpend()).toMatchObject({ ok: false, error: 'no Loki URL' });
  });
});

describe('restoreSpend edge cases', () => {
  test('drops a repeated id and flags a truncated read', async () => {
    const line = JSON.stringify({ id: 'a', at: '2026-12-03T00:00:00Z', provider: 'haiku', costUsd: 1 });
    const mkT = (n: number) => new Tracker({ lokiUrl: 'http://loki/loki/api/v1/push', line: () => {}, fetchImpl: (async () => Response.json({ data: { result: [{ values: Array.from({ length: n }, (_, i) => [String(i), line]) }] } })) as unknown as typeof fetch });
    const now = new Date('2026-12-21T00:00:00Z');
    const a = mkT(2);
    expect(await a.restoreSpend(now)).toMatchObject({ ok: true, restoredUsd: 1 });
    expect(await mkT(5000).restoreSpend(now)).toMatchObject({ ok: false, error: expect.stringContaining('undercounted') });
  });
});

describe('render mode', () => {
  const providers = () => ({ ollama: setup(async () => ({ text: 'local', tokensIn: 1, tokensOut: 1 })), haiku: setup(async () => ({ text: 'hosted', tokensIn: 1, tokensOut: 1 })) });
  const on = { active: () => true, live: new Set(['kuma-triage']) };
  const gw = (renderMode = on) => new Gateway({ providers: providers(), tracker: new Tracker({ line: () => {} }), hostedMonthlyCapUsd: 100, renderMode });

  test('a live caller goes to Haiku, and every other local call is deferred', async () => {
    expect((await gw().ask({ caller: 'kuma-triage', provider: 'ollama', prompt: 'p' })).text).toBe('hosted');
    const r = await gw().ask({ caller: 'desk-review', provider: 'ollama', prompt: 'p' });
    expect(r.ok).toBe(false);
    expect(r.record.error).toStartWith('deferred:');
    const triage = { messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], format: 'json' as const };
    // `format: "json"` holds on Haiku too: prose is a failed call, an object passes.
    expect((await gw().ask({ caller: 'kuma-triage', provider: 'ollama', prompt: '', chat: triage })).record.error).toBe('the hosted answer was not JSON');
    const lines: string[] = [];
    await new Gateway({ providers: providers(), tracker: new Tracker({ line: (l: string) => lines.push(l) }), hostedMonthlyCapUsd: 100, renderMode: on }).ask({ caller: 'kuma-triage', provider: 'ollama', prompt: '', chat: triage });
    expect(lines.filter((l) => l.includes('"result":"error"')).length).toBe(1);
    expect(lines.filter((l) => l.includes('"result":"ok"'))).toEqual([]);
    const json = { ...providers(), haiku: setup(async () => ({ text: '```json\n{"act":false}\n```', tokensIn: 1, tokensOut: 1 })) };
    const ok = new Gateway({ providers: json, tracker: new Tracker({ line: () => {} }), hostedMonthlyCapUsd: 100, renderMode: on });
    expect((await ok.ask({ caller: 'kuma-triage', provider: 'ollama', prompt: '', chat: triage })).text).toBe('{"act":false}');
    const tools = await gw().ask({ caller: 'kuma-triage', provider: 'ollama', prompt: '', chat: { ...triage, tools: [{}] } });
    expect(tools.record.error).toStartWith('deferred:');
  });

  test('a now call runs on the borrowed card and hands it back, or is deferred', async () => {
    let back = 0;
    const lend = async () => ({ lane: 'a', done: () => void back++ });
    const all = providers();
    const g = new Gateway({ providers: { ...all, ollama: { ...all.ollama, lanes: ['a'] } }, tracker: new Tracker({ line: () => {} }), hostedMonthlyCapUsd: 100, renderMode: { ...on, lend } });
    const r = await g.ask({ caller: 'mcp-ask-qwen', provider: 'ollama', prompt: 'p', now: true });
    expect([r.text, back]).toEqual(['local', 1]);
    const none = await gw({ ...on, lend: async () => null } as never).ask({ caller: 'mcp-ask-qwen', provider: 'ollama', prompt: 'p', now: true });
    expect(none.record.error).toStartWith('deferred:');
  });

  test('a now call that waited in the queue borrows the card in its own turn', async () => {
    let rendering = false;
    let release = () => {};
    let back = 0;
    const held = setup(async (req) => {
      if (req.prompt === 'first') await new Promise<void>((r) => (release = r));
      return { text: req.lane ?? 'none', tokensIn: 1, tokensOut: 1 };
    });
    const g = new Gateway({ providers: { ollama: { ...held, lanes: ['a'], concurrency: () => 1 } }, tracker: new Tracker({ line: () => {} }), hostedMonthlyCapUsd: 100, renderMode: { active: () => rendering, live: new Set<string>(), lend: async () => ({ lane: 'a', done: () => void back++ }) } });
    const first = g.ask({ caller: 'x', provider: 'ollama', prompt: 'first' });
    const second = g.ask({ caller: 'x', provider: 'ollama', prompt: 'second', now: true });
    await Bun.sleep(1);
    rendering = true;
    release();
    await first;
    expect([(await second).text, back]).toEqual(['a', 1]);
  });

  test('with render mode off, the call stays local', async () => {
    expect((await gw({ ...on, active: () => false }).ask({ caller: 'kuma-triage', provider: 'ollama', prompt: 'p' })).text).toBe('local');
  });
});
