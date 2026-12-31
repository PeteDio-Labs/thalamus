import { expect, test } from 'bun:test';
import { parseCallerTokens } from './callers';
import { LaterQueue } from './later';
import { Cortex } from './cortex/cortex';
import { handleQueue, handleRender, type Llm } from './routes';

test('a caller named "shared" and the legacy token cannot read each other\'s queued answers', async () => {
  const later = new LaterQueue({ ask: async () => ({ ok: true, text: 'answer', record: {} }) as never, held: () => false });
  const named = 'n'.repeat(40);
  const legacy = 'l'.repeat(40);
  const llm = { later, callers: parseCallerTokens(`shared=${named}`), askToken: legacy } as unknown as Llm;
  const read = (token: string, id: string) => handleQueue(new Request('http://x/v1/queue', { headers: { authorization: `Bearer ${token}` } }), llm, id).status;
  const theirs = later.add({ caller: 'shared', provider: 'ollama', prompt: 'p' } as never, 'caller:shared')!;
  const old = later.add({ caller: 'x', provider: 'ollama', prompt: 'p' } as never, 'legacy')!;
  await Bun.sleep(1);
  expect([read(named, theirs), read(legacy, theirs)]).toEqual([200, 403]);
  expect([read(legacy, old), read(named, old)]).toEqual([200, 403]);
});

test('GET /v1/render reads the relay on each call, and a relay that does not answer is not an empty job', async () => {
  const later = new LaterQueue({ ask: async () => ({ ok: true, text: 'a', record: {} }) as never, held: () => true });
  later.add({ caller: 'x', provider: 'ollama', prompt: 'p' } as never, 'legacy');
  let answer: () => Response = () => Response.json({ holds: ['laptop'], job: { id: 'bus-clay', done: 100, total: 466, secondsLeft: 900, extra: 'x' } });
  const cortex = new Cortex([{ id: 'laptop', url: 'http://laptop', role: 'boost', models: { short: 'm' } }], {
    render: { statusUrl: 'http://relay/holds', lanes: ['laptop'] },
    fetchImpl: (async () => answer()) as unknown as typeof fetch,
  });
  const token = 'l'.repeat(40);
  const llm = { later, cortex, callers: parseCallerTokens(''), askToken: token } as unknown as Llm;
  const read = async (t = token) => handleRender(new Request('http://x/v1/render', { headers: { authorization: `Bearer ${t}` } }), llm);
  expect(await (await read()).json()).toEqual({ renderMode: false, renderAllUntil: null, cards: [], relay: 'ok', job: { id: 'bus-clay', done: 100, total: 466, secondsLeft: 900 }, queue: { waiting: 1, running: 0 } });
  answer = () => new Response('', { status: 500 });
  expect(await (await read()).json()).toMatchObject({ relay: 'unreachable', job: null });
  expect((await read('z'.repeat(40))).status).toBe(401);
});
