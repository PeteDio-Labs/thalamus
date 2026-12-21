import { describe, expect, test } from 'bun:test';
import { OllamaPool, parseLanes } from './pool';

const req = { caller: 'c', provider: 'ollama', prompt: 'p' } as const;
const ok = Response.json({ message: { content: 'ok' } });
const mk = (down: string[] = []) => {
  const hits: string[] = [];
  const f = (async (u: string) => {
    const host = new URL(u).host;
    hits.push(host);
    if (down.includes(host)) throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    return ok.clone();
  }) as unknown as typeof fetch;
  return { hits, f };
};

describe('parseLanes', () => {
  test('reads names, urls and per-lane models', () => {
    expect(parseLanes('a=http://x:1|qwen3:4b, b=http://y:2/', 'qwen3:8b')).toEqual([
      { name: 'a', url: 'http://x:1', model: 'qwen3:4b' },
      { name: 'b', url: 'http://y:2', model: 'qwen3:8b' },
    ]);
  });
  test('a malformed or duplicate entry yields no pool', () => {
    expect(parseLanes('a=http://x:1,oops', 'm')).toEqual([]);
    expect(parseLanes('a=http://x:1,a=http://y:1', 'm')).toEqual([]);
    expect(parseLanes('', 'm')).toEqual([]);
  });
});

describe('OllamaPool', () => {
  const lanes = parseLanes('a=http://a:1,b=http://b:1,c=http://c:1', 'm');
  test('rotates through the lanes in turn', async () => {
    const { hits, f } = mk();
    const p = new OllamaPool(lanes, { fetchImpl: f });
    const got: string[] = [];
    for (let i = 0; i < 6; i++) got.push((await p.call(req, new AbortController().signal)).lane!);
    expect(got).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);
    expect(hits).toHaveLength(6);
  });
  test('skips a lane that refuses, and retries it after the cooldown', async () => {
    const { f } = mk(['b:1']);
    let t = 0;
    const p = new OllamaPool(lanes, { fetchImpl: f, downMs: 1000, now: () => t });
    const sig = new AbortController().signal;
    expect((await p.call(req, sig)).lane).toBe('a');
    expect((await p.call(req, sig)).lane).toBe('c'); // b refused, c served
    expect(p.health().find((h) => h.lane === 'b')!.down).toBe(true);
    const next = [(await p.call(req, sig)).lane, (await p.call(req, sig)).lane];
    expect(next).not.toContain('b');
    t = 2000;
    expect(p.health().find((h) => h.lane === 'b')!.down).toBe(false);
  });
  test('fails when every lane refuses', async () => {
    const { f } = mk(['a:1', 'b:1', 'c:1']);
    await expect(new OllamaPool(lanes, { fetchImpl: f }).call(req, new AbortController().signal)).rejects.toThrow('every ollama lane');
  });
  test('a reset after the request went out does not move to another lane, and the error names its lane', async () => {
    const hits: string[] = [];
    const f = (async (u: string) => { hits.push(u); throw new TypeError('terminated'); }) as unknown as typeof fetch;
    const e = await new OllamaPool(lanes, { fetchImpl: f }).call(req, new AbortController().signal).catch((x) => x);
    expect(hits).toHaveLength(1);
    expect(e.lane).toBe('a');
  });
  test('node-style refusal (code under cause) moves on', async () => {
    const f = (async (u: string) => { if (u.includes('a:1')) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); return ok.clone(); }) as unknown as typeof fetch;
    expect((await new OllamaPool(lanes, { fetchImpl: f }).call(req, new AbortController().signal)).lane).toBe('b');
  });
  test('a pinned lane runs there only, even when it is down, and an unknown lane is refused', async () => {
    const { hits, f } = mk(['b:1']);
    const p = new OllamaPool(lanes, { fetchImpl: f });
    const sig = new AbortController().signal;
    expect((await p.call({ ...req, lane: 'c' }, sig)).lane).toBe('c');
    expect((await p.call({ ...req, lane: 'c' }, sig)).lane).toBe('c');
    await expect(p.call({ ...req, lane: 'b' }, sig)).rejects.toThrow('lane b refused');
    expect(hits.filter((h) => h === 'a:1')).toHaveLength(0);
    await expect(p.call({ ...req, lane: 'zz' }, sig)).rejects.toThrow('no ollama lane named zz');
  });
  test('an HTTP error does not move to another lane', async () => {
    const hits: string[] = [];
    const f = (async (u: string) => { hits.push(u); return new Response('x', { status: 500 }); }) as unknown as typeof fetch;
    await expect(new OllamaPool(lanes, { fetchImpl: f }).call(req, new AbortController().signal)).rejects.toThrow('500');
    expect(hits).toHaveLength(1);
  });
});
