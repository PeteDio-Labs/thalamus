import { expect, test } from 'bun:test';
import { parseCallerTokens } from './callers';
import { LaterQueue } from './later';
import { handleQueue, type Llm } from './routes';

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
