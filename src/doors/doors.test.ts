import { EmbeddingsDoor } from './embeddings';
import { describe, expect, test } from 'bun:test';
import { Tracker } from '../llm';
import { handleDoor, loadDoors, DoorConfigError } from './index';
import { parseDoorLanes, parseDoorTokens } from './shared';

const TOK = 'a'.repeat(24);
const env = (extra: Record<string, string> = {}) => ({ LLM_DOOR_TOKENS: `rec=${TOK}`, ...extra }) as NodeJS.ProcessEnv;
const mk = () => {
  const lines: string[] = [];
  return { tracker: new Tracker({ line: (l) => lines.push(l) }), lines };
};
const post = (path: string, body: BodyInit, headers: Record<string, string> = { authorization: `Bearer ${TOK}`, 'content-type': 'application/json' }) => new Request(`http://x${path}`, { method: 'POST', headers, body });
const json = (o: unknown) => JSON.stringify(o);
const reply = (o: unknown, status = 200) => async () => new Response(json(o), { status });

describe('config', () => {
  test('tokens parse, and a short or repeated entry is counted', () => {
    expect(parseDoorTokens(`a=${TOK},b=short,a=${'b'.repeat(24)}`).skipped).toBe(2);
    expect(parseDoorTokens(`a=${TOK},b=${TOK}`).skipped).toBe(1);
    expect(parseDoorTokens(`a=${TOK}`).tokens.get(TOK)).toBe('a');
  });
  test('lane lists refuse a malformed or duplicate entry', () => {
    expect(parseDoorLanes('a=http://h:1,b=http://i:2|m')).toEqual([{ name: 'a', url: 'http://h:1' }, { name: 'b', url: 'http://i:2', model: 'm' }]);
    expect(parseDoorLanes('a=http://h:1,b=nope')).toBeNull();
    expect(parseDoorLanes('a=http://h:1,a=http://i:2')).toBeNull();
    expect(parseDoorLanes(undefined)).toEqual([]);
  });
  test('a door without tokens refuses to start', () => {
    expect(() => loadDoors({ LLM_EMBED_LANES: 'a=http://h:1' } as NodeJS.ProcessEnv)).toThrow(DoorConfigError);
    expect(() => loadDoors(env({ LLM_EMBED_LANES: 'bad' }))).toThrow(DoorConfigError);
    expect(() => loadDoors(env({ LLM_IMAGE_URL: 'ftp://x' }))).toThrow(DoorConfigError);
    expect(() => loadDoors(env({ LLM_EMBED_LANES: 'a=http://h:1|m1,b=http://i:2|m2' }))).toThrow(DoorConfigError);
    expect(() => loadDoors(env({ LLM_EMBED_LANES: 'a=http://h:1', LLM_EMBED_TIMEOUT_MS: 'soon' }))).toThrow(DoorConfigError);
  });
  test('no setting means no door', async () => {
    const { tracker } = mk();
    expect(await handleDoor(post('/v1/embeddings', '{}'), '/v1/embeddings', loadDoors(env()), tracker)).toBeNull();
  });
});

describe('auth', () => {
  test('a missing or wrong bearer is 401 and nothing is forwarded', async () => {
    const { tracker } = mk();
    let hit = 0;
    const doors = loadDoors(env({ LLM_EMBED_LANES: 'a=http://h:1' }), (async () => (hit++, new Response('{}'))) as unknown as typeof fetch);
    for (const h of [{} as Record<string, string>, { authorization: 'Bearer wrong' }]) {
      const r = await handleDoor(post('/v1/embeddings', '{}', h), '/v1/embeddings', doors, tracker);
      expect(r!.status).toBe(401);
    }
    expect(hit).toBe(0);
  });
  test('GET is 405', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env({ LLM_EMBED_LANES: 'a=http://h:1' }));
    const r = await handleDoor(new Request('http://x/v1/embeddings'), '/v1/embeddings', doors, tracker);
    expect(r!.status).toBe(405);
  });
});

describe('embeddings', () => {
  const lanes = { LLM_EMBED_LANES: 'one=http://h:1,two=http://i:2' };
  test('returns the OpenAI shape, forces the model, keeps to the first lane and audits without text', async () => {
    const { tracker, lines } = mk();
    const seen: Array<{ url: string; body: { model: string; input: string[] } }> = [];
    const doors = loadDoors(env(lanes), (async (url: string, init: RequestInit) => {
      seen.push({ url, body: JSON.parse(init.body as string) });
      return new Response(json({ embeddings: [[0.1, 0.2], [0.3, 0.4]], prompt_eval_count: 7 }));
    }) as unknown as typeof fetch);
    const r = await handleDoor(post('/v1/embeddings', json({ model: 'text-embedding-3-small', input: ['secret one', 'secret two'] })), '/v1/embeddings', doors, tracker);
    const j = (await r!.json()) as { data: Array<{ index: number; embedding: number[] }>; model: string; usage: { prompt_tokens: number } };
    expect(r!.status).toBe(200);
    expect(j.data.map((d) => d.index)).toEqual([0, 1]);
    expect(j.model).toBe('qwen3-embedding:0.6b');
    expect(j.usage.prompt_tokens).toBe(7);
    expect(seen[0]!.body.model).toBe('qwen3-embedding:0.6b');
    await handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', doors, tracker);
    expect(seen.map((s) => s.url)).toEqual(['http://h:1/api/embed', 'http://h:1/api/embed']);
    expect(lines.join('')).not.toContain('secret');
    expect(JSON.parse(lines[0]!)).toMatchObject({ caller: 'rec', lane: 'one', result: 'ok', tokensIn: 7 });
  });
  test('a refused connection moves to the next lane; a 500 does not', async () => {
    const { tracker } = mk();
    const refused = Object.assign(new Error('refused'), { code: 'ConnectionRefused' });
    const calls: string[] = [];
    const doors = loadDoors(env(lanes), (async (url: string) => {
      calls.push(url);
      if (url.startsWith('http://h')) throw refused;
      return new Response(json({ embeddings: [[1]] }));
    }) as unknown as typeof fetch);
    const r = await handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', doors, tracker);
    expect(r!.status).toBe(200);
    expect(calls).toEqual(['http://h:1/api/embed', 'http://i:2/api/embed']);
    let hits = 0;
    const bad = loadDoors(env(lanes), (async () => (hits++, new Response('{}', { status: 500 }))) as unknown as typeof fetch);
    expect((await handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', bad, tracker))!.status).toBe(502);
    expect(hits).toBe(1);
    hits = 0;
    const reset = loadDoors(env(lanes), (async () => (hits++, Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' })))) as unknown as typeof fetch);
    expect((await handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', reset, tracker))!.status).toBe(502);
    expect(hits).toBe(1);
  });
  test('the first lane takes calls again once its skip time passes', async () => {
    const { tracker } = mk();
    let stopped = true;
    let clock = 0;
    const calls: string[] = [];
    const door = new EmbeddingsDoor({
      lanes: [{ name: 'one', url: 'http://h:1' }, { name: 'two', url: 'http://i:2' }],
      model: 'm',
      downMs: 1000,
      now: () => clock,
      fetchImpl: (async (url: string) => {
        calls.push(url.slice(0, 8));
        if (stopped && url.startsWith('http://h')) throw Object.assign(new Error('refused'), { code: 'ConnectionRefused' });
        return new Response(json({ embeddings: [[1]] }));
      }) as unknown as typeof fetch,
    });
    const call = () => door.handle(post('/v1/embeddings', json({ input: 'x' })), 'rec', tracker);
    await call();
    stopped = false;
    await call();
    clock = 1001;
    await call();
    expect(calls).toEqual(['http://h', 'http://i', 'http://i', 'http://h']);
  });
  test('a lane that hangs or breaks fails that call and the next one goes to the fallback; a 400 does not', async () => {
    const { tracker } = mk();
    for (const [first, next] of [['reset', 'i'], [500, 'i'], [404, 'i'], [400, 'h']] as const) {
      const calls: string[] = [];
      const doors = loadDoors(env(lanes), (async (url: string) => {
        calls.push(url.slice(7, 8));
        if (calls.length > 1) return new Response(json({ embeddings: [[1]] }));
        if (first === 'reset') throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
        return new Response('{}', { status: first });
      }) as unknown as typeof fetch);
      const call = () => handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', doors, tracker);
      expect((await call())!.status).toBe(502);
      expect((await call())!.status).toBe(200);
      expect(calls).toEqual(['h', next]);
    }
  });
  test('a 401 or 502 from a token door moves this call to the next lane', async () => {
    const { tracker } = mk();
    for (const status of [401, 502]) {
      const doors = loadDoors(env(lanes), (async (url: string) => (url.startsWith('http://h') ? new Response('no', { status }) : new Response(json({ embeddings: [[1]] })))) as unknown as typeof fetch);
      expect((await handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', doors, tracker))!.status).toBe(200);
    }
  });
  test('base64 encoding returns float32 bytes', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(lanes), reply({ embeddings: [[1, 2]] }) as unknown as typeof fetch);
    const r = await handleDoor(post('/v1/embeddings', json({ input: 'x', encoding_format: 'base64' })), '/v1/embeddings', doors, tracker);
    const j = (await r!.json()) as { data: Array<{ embedding: string }> };
    expect([...new Float32Array(Buffer.from(j.data[0]!.embedding, 'base64').buffer.slice(0, 8))]).toEqual([1, 2]);
  });
  test('the embeddings lane call refuses redirects', async () => {
    const { tracker } = mk();
    let opts: RequestInit | undefined;
    const doors = loadDoors(env(lanes), (async (_u: string, init: RequestInit) => ((opts = init), new Response(json({ embeddings: [[1]] })))) as unknown as typeof fetch);
    await handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', doors, tracker);
    expect(opts!.redirect).toBe('error');
  });
  test('a non-numeric vector element is a 502', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(lanes), reply({ embeddings: [['a', null]] }) as unknown as typeof fetch);
    expect((await handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', doors, tracker))!.status).toBe(502);
  });
  test('a wrong vector count is a 502, and bad input is a 400', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(lanes), reply({ embeddings: [[1]] }) as unknown as typeof fetch);
    expect((await handleDoor(post('/v1/embeddings', json({ input: ['a', 'b'] })), '/v1/embeddings', doors, tracker))!.status).toBe(502);
    for (const input of [[], '', [1], Array(65).fill('x'), 'x'.repeat(8001)]) {
      expect((await handleDoor(post('/v1/embeddings', json({ input })), '/v1/embeddings', doors, tracker))!.status).toBe(400);
    }
    expect((await handleDoor(post('/v1/embeddings', 'nope'), '/v1/embeddings', doors, tracker))!.status).toBe(400);
  });
  test('every lane refusing is a 502 that says so', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(lanes), (async () => {
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    }) as unknown as typeof fetch);
    const r = await handleDoor(post('/v1/embeddings', json({ input: 'x' })), '/v1/embeddings', doors, tracker);
    expect(r!.status).toBe(502);
    expect(JSON.stringify(await r!.json())).toContain('every embedding lane');
  });
});

describe('images', () => {
  const cfg = { LLM_IMAGE_URL: 'http://img:9', LLM_IMAGE_MODEL: 'sdxl' };
  test('forwards one validated request with the lane model', async () => {
    const { tracker, lines } = mk();
    let sent: { url: string; body: Record<string, unknown> } | undefined;
    const doors = loadDoors(env(cfg), (async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(init.body as string) };
      return new Response(json({ data: [{ b64_json: 'AAAA' }] }), { headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch);
    const r = await handleDoor(post('/v1/images/generations', json({ prompt: 'a red fox', model: 'dall-e-3', size: '512x512' })), '/v1/images/generations', doors, tracker);
    expect(r!.status).toBe(200);
    expect(sent).toEqual({ url: 'http://img:9/v1/images/generations', body: { prompt: 'a red fox', n: 1, size: '512x512', response_format: 'b64_json', model: 'sdxl' } });
    expect(lines.join('')).not.toContain('red fox');
  });
  test('refuses n over 1, unknown fields, odd sizes and url output', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(cfg), reply({}) as unknown as typeof fetch);
    for (const extra of [{ n: 2 }, { evil: 1 }, { size: '4096x4096' }, { response_format: 'url' }, { prompt: '' }]) {
      const r = await handleDoor(post('/v1/images/generations', json({ prompt: 'x', ...extra })), '/v1/images/generations', doors, tracker);
      expect(r!.status).toBe(400);
    }
  });
  test('a second request while one runs gets 429', async () => {
    const { tracker } = mk();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const doors = loadDoors(env(cfg), (async () => (await gate, new Response(json({ data: [{ b64_json: 'AA' }] })))) as unknown as typeof fetch);
    const first = handleDoor(post('/v1/images/generations', json({ prompt: 'x' })), '/v1/images/generations', doors, tracker);
    const second = await handleDoor(post('/v1/images/generations', json({ prompt: 'y' })), '/v1/images/generations', doors, tracker);
    expect(second!.status).toBe(429);
    release();
    expect((await first)!.status).toBe(200);
    // The slot frees, so a later request runs.
    expect((await handleDoor(post('/v1/images/generations', json({ prompt: 'z' })), '/v1/images/generations', doors, tracker))!.status).toBe(200);
  });
  test('an HTML 200 or an empty image from the lane is a 502, not ok', async () => {
    const { tracker, lines } = mk();
    for (const res of [() => new Response('<html>oops</html>', { headers: { 'content-type': 'text/html' } }), () => new Response(json({ data: [] }))]) {
      const doors = loadDoors(env(cfg), (async () => res()) as unknown as typeof fetch);
      expect((await handleDoor(post('/v1/images/generations', json({ prompt: 'x' })), '/v1/images/generations', doors, tracker))!.status).toBe(502);
    }
    expect(lines.every((l) => JSON.parse(l).result === 'error')).toBe(true);
  });
  test('a redirect from the lane is refused, not followed', async () => {
    const { tracker } = mk();
    let opts: RequestInit | undefined;
    const doors = loadDoors(env(cfg), (async (_u: string, init: RequestInit) => ((opts = init), new Response(json({ data: [{ b64_json: 'AA' }] })))) as unknown as typeof fetch);
    await handleDoor(post('/v1/images/generations', json({ prompt: 'x' })), '/v1/images/generations', doors, tracker);
    expect(opts!.redirect).toBe('error');
  });
  test('a refused request is audited too', async () => {
    const { tracker, lines } = mk();
    const doors = loadDoors(env(cfg), reply({}) as unknown as typeof fetch);
    await handleDoor(post('/v1/images/generations', json({ prompt: '' })), '/v1/images/generations', doors, tracker);
    expect(JSON.parse(lines[0]!)).toMatchObject({ result: 'error', caller: 'rec' });
  });
  test('a lane that errors is a 502 and the slot frees', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(cfg), reply({}, 500) as unknown as typeof fetch);
    expect((await handleDoor(post('/v1/images/generations', json({ prompt: 'x' })), '/v1/images/generations', doors, tracker))!.status).toBe(502);
    expect((await handleDoor(post('/v1/images/generations', json({ prompt: 'x' })), '/v1/images/generations', doors, tracker))!.status).toBe(502);
  });
});

describe('whisper', () => {
  const cfg = { LLM_WHISPER_URL: 'http://w:8', LLM_WHISPER_MODEL: 'small' };
  const form = (fields: Record<string, string | Blob>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (typeof v === 'string') f.set(k, v);
      else f.set(k, v, 'a.wav');
    }
    return f;
  };
  const audio = () => new File([new Uint8Array([1, 2, 3, 4])], 'a.wav', { type: 'audio/wav' });
  test('forwards the file with the lane model and audits the audio by hash', async () => {
    const { tracker, lines } = mk();
    let sent: FormData | undefined;
    const doors = loadDoors(env(cfg), (async (_u: string, init: RequestInit) => {
      sent = init.body as FormData;
      return new Response(json({ text: 'hello there' }));
    }) as unknown as typeof fetch);
    const r = await handleDoor(post('/v1/audio/transcriptions', form({ file: audio(), model: 'whisper-1', language: 'en' }), { authorization: `Bearer ${TOK}` }), '/v1/audio/transcriptions', doors, tracker);
    expect(r!.status).toBe(200);
    expect(sent!.get('model')).toBe('small');
    expect(sent!.get('language')).toBe('en');
    expect((sent!.get('file') as File).size).toBe(4);
    expect(lines.join('')).not.toContain('hello there');
    expect(JSON.parse(lines[0]!)).toMatchObject({ caller: 'rec', model: 'small', promptChars: 4, result: 'ok' });
  });
  test('refuses a missing file, an unknown field, a bad format and a non-multipart body', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(cfg), reply({ text: '' }) as unknown as typeof fetch);
    const a: Record<string, string> = { authorization: `Bearer ${TOK}` };
    const run = (body: BodyInit, h = a) => handleDoor(post('/v1/audio/transcriptions', body, h), '/v1/audio/transcriptions', doors, tracker);
    expect((await run(form({ model: 'x' })))!.status).toBe(400);
    expect((await run(form({ file: audio(), evil: '1' })))!.status).toBe(400);
    expect((await run(form({ file: audio(), response_format: 'srt' })))!.status).toBe(400);
    expect((await run(form({ file: audio(), language: 'english' })))!.status).toBe(400);
    expect((await run('{}', { ...a, 'content-type': 'application/json' }))!.status).toBe(400);
  });
  test('a chunked upload past the cap is cut off at 413 without a content-length', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(cfg), reply({}) as unknown as typeof fetch);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (sent++ < 40) c.enqueue(chunk); else c.close(); } });
    const req = new Request('http://x/v1/audio/transcriptions', { method: 'POST', headers: { authorization: `Bearer ${TOK}`, 'content-type': 'multipart/form-data; boundary=zz' }, body, duplex: 'half' } as RequestInit);
    expect((await handleDoor(req, '/v1/audio/transcriptions', doors, tracker))!.status).toBe(413);
    expect(sent).toBeLessThan(40);
  });
  test('a Whisper 200 that is HTML is a 502', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(cfg), (async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch);
    const r = await handleDoor(post('/v1/audio/transcriptions', form({ file: audio() }), { authorization: `Bearer ${TOK}` }), '/v1/audio/transcriptions', doors, tracker);
    expect(r!.status).toBe(502);
  });
  test('a stalled upload times out with 408, is audited and frees the slot', async () => {
    const { readCapped } = await import('./shared');
    const { tracker, lines } = mk();
    const doors = loadDoors(env({ LLM_IMAGE_URL: 'http://img:9' }), reply({ data: [{ b64_json: 'AA' }] }) as unknown as typeof fetch);
    const stalled = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); } });
    await expect(readCapped(new Request('http://x', { method: 'POST', body: stalled, duplex: 'half' } as RequestInit), 100, 50)).rejects.toMatchObject({ status: 408 });
    const aborted = new ReadableStream<Uint8Array>({ start(c) { c.error(new Error('client gone')); } });
    const req = new Request('http://x/v1/images/generations', { method: 'POST', headers: { authorization: `Bearer ${TOK}` }, body: aborted, duplex: 'half' } as RequestInit);
    expect((await handleDoor(req, '/v1/images/generations', doors, tracker))!.status).toBe(400);
    expect(JSON.parse(lines[0]!)).toMatchObject({ result: 'error' });
    expect((await handleDoor(post('/v1/images/generations', json({ prompt: 'x' })), '/v1/images/generations', doors, tracker))!.status).toBe(200);
  });
  test('a full Whisper lane answers 429 before reading the upload', async () => {
    const { tracker } = mk();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const doors = loadDoors(env(cfg), (async () => (await gate, new Response(json({ text: '' })))) as unknown as typeof fetch);
    const mkreq = () => post('/v1/audio/transcriptions', form({ file: audio() }), { authorization: `Bearer ${TOK}` });
    const a = handleDoor(mkreq(), '/v1/audio/transcriptions', doors, tracker);
    const b = handleDoor(mkreq(), '/v1/audio/transcriptions', doors, tracker);
    expect((await handleDoor(mkreq(), '/v1/audio/transcriptions', doors, tracker))!.status).toBe(429);
    release();
    expect([(await a)!.status, (await b)!.status]).toEqual([200, 200]);
  });
  test('a file over 25 MB is 413', async () => {
    const { tracker } = mk();
    const doors = loadDoors(env(cfg), reply({}) as unknown as typeof fetch);
    const big = new File([new Uint8Array(25 * 1024 * 1024 + 1)], 'big.wav');
    const r = await handleDoor(post('/v1/audio/transcriptions', form({ file: big }), { authorization: `Bearer ${TOK}` }), '/v1/audio/transcriptions', doors, tracker);
    expect(r!.status).toBe(413);
  });
});

describe('upstream bearer', () => {
  test('LLM_IMAGE_TOKEN and LLM_WHISPER_TOKEN reach the lane as a bearer, and unset sends none', async () => {
    const { tracker } = mk();
    const seen: Array<string | undefined> = [];
    const f = (async (_u: string, init: RequestInit) => ((seen.push((init.headers as Record<string, string>).authorization)), new Response(json({ data: [{ b64_json: 'AA' }], text: '' }), { headers: { 'content-type': 'application/json' } }))) as unknown as typeof fetch;
    const withTok = loadDoors(env({ LLM_IMAGE_URL: 'http://img:9', LLM_IMAGE_TOKEN: 'shim-secret', LLM_WHISPER_URL: 'http://w:8', LLM_WHISPER_TOKEN: 'whisper-secret' }), f);
    await handleDoor(post('/v1/images/generations', json({ prompt: 'x' })), '/v1/images/generations', withTok, tracker);
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array([1, 2])], 'a.wav'));
    await handleDoor(post('/v1/audio/transcriptions', fd, { authorization: `Bearer ${TOK}` }), '/v1/audio/transcriptions', withTok, tracker);
    const bare = loadDoors(env({ LLM_IMAGE_URL: 'http://img:9' }), f);
    await handleDoor(post('/v1/images/generations', json({ prompt: 'x' })), '/v1/images/generations', bare, tracker);
    expect(seen).toEqual(['Bearer shim-secret', 'Bearer whisper-secret', undefined]);
  });
});

describe('app wiring', () => {
  test('createApp serves a door ahead of the Access check', async () => {
    const { createApp } = await import('../app');
    const { Gateway } = await import('../llm');
    const { tracker } = mk();
    const doors = loadDoors(env({ LLM_EMBED_LANES: 'a=http://h:1' }), reply({ embeddings: [[1]] }) as unknown as typeof fetch);
    const llm = { gateway: new Gateway({ providers: {}, tracker, hostedMonthlyCapUsd: 1 }), tracker, askToken: '', capUsd: 1 };
    const app = createApp({ verifier: { verify: async () => { throw new Error('no jwt'); } } as never, llm, doors });
    expect((await app(post('/v1/embeddings', json({ input: 'x' })))).status).toBe(200);
    // An unconfigured door falls through to the Access check, which this fake verifier fails.
    await expect(app(post('/v1/images/generations', json({ prompt: 'x' })))).rejects.toThrow('no jwt');
  });
});
