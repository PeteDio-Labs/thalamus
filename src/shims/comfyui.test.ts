import { describe, expect, test } from 'bun:test';
import { createShim, fill, sdxlWorkflow } from './comfyui';

const TOK = 't'.repeat(24);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const hdr = { authorization: `Bearer ${TOK}`, 'content-type': 'application/json' };
const req = (body: unknown, h: Record<string, string> = hdr) => new Request('http://x/v1/images/generations', { method: 'POST', headers: h, body: JSON.stringify(body) });

/** A fake ComfyUI that finishes after `polls` history reads. */
function fake(polls = 1) {
  const log: string[] = [];
  let sent: { prompt: Record<string, { inputs: Record<string, unknown> }> } | undefined;
  let reads = 0;
  const f = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    log.push(`${init?.method ?? 'GET'} ${u.pathname}`);
    if (u.pathname === '/prompt') {
      sent = JSON.parse(init!.body as string);
      return Response.json({ prompt_id: 'abcd1234-ef' });
    }
    if (u.pathname === '/history/abcd1234-ef') {
      return Response.json(++reads < polls ? {} : { 'abcd1234-ef': { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] } } } });
    }
    if (u.pathname === '/view') return new Response(PNG);
    if (u.pathname === '/system_stats') return Response.json({});
    return new Response('?', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, log, sent: () => sent };
}

describe('workflow', () => {
  test('fill replaces placeholders on a copy', () => {
    const wf = sdxlWorkflow('m.safetensors');
    const out = fill(wf, { prompt: 'a fox', width: 512, height: 768, seed: 7 });
    expect(out['2']!.inputs.text).toBe('a fox');
    expect(out['4']!.inputs).toMatchObject({ width: 512, height: 768 });
    expect(out['5']!.inputs.seed).toBe(7);
    expect(wf['2']!.inputs.text).toBe('{{prompt}}');
  });
  test('a workflow with no prompt placeholder is refused', () => {
    expect(() => fill({ '1': { class_type: 'X', inputs: { a: 1 } } }, { prompt: 'x', width: 1, height: 1, seed: 1 })).toThrow('{{prompt}}');
  });
});

describe('shim', () => {
  const mk = (polls = 1, extra = {}) => {
    const c = fake(polls);
    return { c, app: createShim({ comfyUrl: 'http://c:8188', workflow: sdxlWorkflow('m'), token: TOK, pollMs: 1, fetchImpl: c.f, ...extra }) };
  };
  test('returns one base64 PNG after polling', async () => {
    const { c, app } = mk(3);
    const r = await app(req({ prompt: 'a fox', size: '512x512', model: 'dall-e-3' }));
    expect(r.status).toBe(200);
    const j = (await r.json()) as { data: Array<{ b64_json: string }> };
    expect([...Buffer.from(j.data[0]!.b64_json, 'base64')]).toEqual([...PNG]);
    expect(c.sent()!.prompt['2']!.inputs.text).toBe('a fox');
    expect(c.sent()!.prompt['4']!.inputs).toMatchObject({ width: 512, height: 512 });
    expect(c.log.filter((l) => l.includes('/history')).length).toBe(3);
  });
  test('an empty token refuses everything, and a wrong one is 401', async () => {
    expect((await mk(1, { token: '' }).app(req({ prompt: 'x' }))).status).toBe(401);
    expect((await mk().app(req({ prompt: 'x' }, { authorization: 'Bearer nope' }))).status).toBe(401);
  });
  test('bad prompt and size are 400', async () => {
    const { app } = mk();
    expect((await app(req({ prompt: '' }))).status).toBe(400);
    expect((await app(req({ prompt: 'x', size: '4096x4096' }))).status).toBe(400);
  });
  test('a second request while one runs is 429', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = fake(1);
    const f = (async (u: string, i?: RequestInit) => (new URL(u).pathname.startsWith('/history') ? (await gate, c.f(u, i)) : c.f(u, i))) as unknown as typeof fetch;
    const app = createShim({ comfyUrl: 'http://c:8188', workflow: sdxlWorkflow('m'), token: TOK, pollMs: 1, fetchImpl: f });
    const first = app(req({ prompt: 'a' }));
    await new Promise((r) => setTimeout(r, 20));
    expect((await app(req({ prompt: 'b' }))).status).toBe(429);
    release();
    expect((await first).status).toBe(200);
    expect((await app(req({ prompt: 'c' }))).status).toBe(200);
  });
  test('no image before the deadline is 504 and frees the lane', async () => {
    const c = fake(10_000);
    const app = createShim({ comfyUrl: 'http://c:8188', workflow: sdxlWorkflow('m'), token: TOK, pollMs: 1, timeoutMs: 30, fetchImpl: c.f });
    expect((await app(req({ prompt: 'a' }))).status).toBe(504);
    // The timed-out job is interrupted and dropped from the queue, so it does not hold the GPU.
    expect(c.log).toContain('POST /interrupt');
    expect(c.log).toContain('POST /queue');
    // The same shim takes the next request, so the busy flag cleared.
    expect((await app(req({ prompt: 'a' }))).status).toBe(504);
  });
  test('a reply that is not a PNG is a 502', async () => {
    const c = fake(1);
    const f = (async (u: string, i?: RequestInit) => (new URL(u).pathname === '/view' ? new Response('<html>') : c.f(u, i))) as unknown as typeof fetch;
    const app = createShim({ comfyUrl: 'http://c:8188', workflow: sdxlWorkflow('m'), token: TOK, pollMs: 1, fetchImpl: f });
    expect((await app(req({ prompt: 'a' }))).status).toBe(502);
  });
  test('a body over 20 KB is 413', async () => {
    expect((await mk().app(req({ prompt: 'x'.repeat(21_000) }))).status).toBe(413);
  });
  test('a ComfyUI that refuses the workflow is a 502, and health reports it', async () => {
    const f = (async (u: string) => (new URL(u).pathname === '/prompt' ? new Response('bad', { status: 400 }) : new Response('down', { status: 500 }))) as unknown as typeof fetch;
    const app = createShim({ comfyUrl: 'http://c:8188', workflow: sdxlWorkflow('m'), token: TOK, pollMs: 1, fetchImpl: f });
    expect((await app(req({ prompt: 'a' }))).status).toBe(502);
    expect((await app(new Request('http://x/health'))).status).toBe(503);
  });
});

test('tells ComfyUI to free the card after an image', async () => {
  const c = fake();
  const app = createShim({ comfyUrl: 'http://c:8188', workflow: sdxlWorkflow('m'), token: TOK, pollMs: 1, fetchImpl: c.f });
  const res = await app(new Request('http://shim/v1/images/generations', { method: 'POST', headers: { authorization: `Bearer ${TOK}` }, body: JSON.stringify({ prompt: 'x' }) }));
  expect(res.status).toBe(200);
  expect(c.log.at(-1)).toBe('POST /free');
});

test('a caller that hangs up stops the job and frees the card', async () => {
  const c = fake(1000);
  const app = createShim({ comfyUrl: 'http://c:8188', workflow: sdxlWorkflow('m'), token: TOK, pollMs: 1, fetchImpl: c.f });
  const gone = new AbortController();
  const res = app(new Request('http://shim/v1/images/generations', { method: 'POST', signal: gone.signal, headers: { authorization: `Bearer ${TOK}` }, body: JSON.stringify({ prompt: 'x' }) }));
  setTimeout(() => gone.abort(), 20);
  expect((await res).status).toBeGreaterThanOrEqual(500);
  expect(c.log).toContain('POST /interrupt');
  expect(c.log.at(-1)).toBe('POST /free');
});
