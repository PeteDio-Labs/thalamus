import { describe, expect, test } from 'bun:test';
import { retryUntil } from './startup';

describe('retryUntil', () => {
  test('tries again with a growing delay until the attempt succeeds', async () => {
    const waits: number[] = [];
    const ok = await retryUntil((n) => {
      if (n === 2) throw new Error('boom');
      return n === 4;
    }, { delaysS: [1, 2], sleep: async (ms) => waits.push(ms) });
    expect(ok).toBe(true);
    expect(waits).toEqual([1000, 2000, 2000]);
  });
  test('gives up after maxTries without sleeping after the last one', async () => {
    const waits: number[] = [];
    let tries = 0;
    expect(await retryUntil(() => (tries++, false), { maxTries: 3, delaysS: [1], sleep: async (ms) => waits.push(ms) })).toBe(false);
    expect(tries).toBe(3);
    expect(waits.length).toBe(2);
  });
});
