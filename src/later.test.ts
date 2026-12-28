import { describe, expect, test } from 'bun:test';
import { LaterQueue } from './later';

const ok = { ok: true, text: 'answer', record: {} } as never;

describe('LaterQueue', () => {
  test('holds a job while the lab renders, runs it after, and keeps the prompt out of the list', async () => {
    let held = true;
    const q = new LaterQueue({ ask: async () => ok, held: () => held });
    const id = q.add({ caller: 'mcp-ask-qwen', provider: 'ollama', prompt: 'secret words' }, 'owner')!;
    await q.drain();
    expect(q.get(id)!.status).toBe('waiting');
    held = false;
    await q.drain();
    expect(q.get(id)).toMatchObject({ status: 'done', text: 'answer', owner: 'owner' });
    expect(JSON.stringify([q.list(), q.get(id)])).not.toContain('secret words');
  });

  test('a job turned away mid-run waits again, and an answer is dropped after a day', async () => {
    let t = 0;
    let turn = 0;
    const q = new LaterQueue({ ask: async () => (++turn === 1 ? ({ ok: false, text: '', record: { error: 'deferred: rendering' } } as never) : ok), held: () => false, now: () => t });
    const id = q.add({ caller: 'c', provider: 'ollama', prompt: 'p' }, 'o')!;
    await Bun.sleep(5);
    expect(q.get(id)!.status).toBe('waiting');
    await q.drain();
    expect(q.get(id)!.status).toBe('done');
    t = 25 * 60 * 60_000;
    expect(q.get(id)).toBeUndefined();
  });
});

test('a waiting job survives a restart, and its prompt leaves the file once it has run', async () => {
  const path = `${(await import('node:fs')).mkdtempSync('/tmp/later-')}/q.db`;
  const first = new LaterQueue({ ask: async () => ok, held: () => true, path });
  const id = first.add({ caller: 'c', provider: 'ollama', prompt: 'unmistakable-prompt-words' }, 'o')!;
  const second = new LaterQueue({ ask: async () => ok, held: () => false, path });
  await second.drain();
  expect(second.get(id)).toMatchObject({ status: 'done', text: 'answer' });
  expect((await Bun.file(path).text()).includes('unmistakable-prompt-words')).toBe(false);
});

test('a failed job waits and runs again, and fails for good after the last wait', async () => {
  let t = 0;
  let calls = 0;
  const q = new LaterQueue({ ask: async () => { calls++; return { ok: false, text: '', record: { result: 'timeout', error: 'no answer' } } as never; }, held: () => false, now: () => t });
  const id = q.add({ caller: 'x', provider: 'ollama', prompt: 'p' } as never, 'o')!;
  await Bun.sleep(1);
  await q.drain();
  expect([calls, q.get(id)?.status]).toEqual([1, 'waiting']);
  for (const wait of [60_000, 300_000, 900_000]) {
    t += wait;
    await q.drain();
  }
  expect([calls, q.get(id)?.status, q.get(id)?.error]).toEqual([4, 'failed', 'no answer']);
});
