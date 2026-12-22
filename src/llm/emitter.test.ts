import { describe, expect, test } from 'bun:test';
import { Emitter, emitterFromEnv, saslFromEnv, toMessage, type Sink } from './emitter';
import { Tracker } from './tracker';
import type { CallRecord } from './types';

const rec = (n: number, over: Partial<CallRecord> = {}): CallRecord => ({
  id: `id${n}`, at: '2026-12-21T12:00:00.000Z', caller: 'triage', provider: 'ollama', model: 'qwen3:8b', lane: 'rtx-3060ti',
  promptHash: 'p', responseHash: 'r', promptChars: 10, responseChars: 5, tokensIn: 7, tokensOut: 3, costUsd: 0, queueMs: 1, latencyMs: 42, result: 'ok', ...over,
});

const fake = (fail = false): Sink & { sent: Array<{ topic: string; n: number }>; values: string[] } => {
  const f = {
    sent: [] as Array<{ topic: string; n: number }>,
    values: [] as string[],
    async send(topic: string, m: Array<{ key: string; value: string }>) {
      if (fail) throw new Error('connect ECONNREFUSED 192.168.50.254:9092');
      f.sent.push({ topic, n: m.length });
      for (const x of m) f.values.push(x.value);
    },
  };
  return f;
};

describe('toMessage', () => {
  test('carries the warehouse fields and no text', () => {
    const m = toMessage(rec(1, { error: 'secret prompt text leaked here' }));
    const v = JSON.parse(m.value);
    expect(Object.keys(v).sort()).toEqual(['caller', 'cost', 'gpu_lane', 'id', 'latency_ms', 'model', 'status', 'tokens_in', 'tokens_out', 'ts']);
    expect(v).toMatchObject({ gpu_lane: 'rtx-3060ti', tokens_in: 7, tokens_out: 3, latency_ms: 42, status: 'ok', caller: 'triage' });
    expect(m.value).not.toContain('secret');
  });
  test('a hosted call names its provider as the lane', () => {
    expect(JSON.parse(toMessage(rec(1, { lane: undefined, provider: 'haiku' })).value).gpu_lane).toBe('haiku');
  });
});

describe('Emitter', () => {
  test('sends batches to llm.calls and counts them', async () => {
    const sink = fake();
    const e = new Emitter({ sink, batchSize: 2 });
    for (let i = 0; i < 5; i++) e.emit(rec(i));
    await e.flush();
    expect(sink.sent).toEqual([{ topic: 'llm.calls', n: 2 }, { topic: 'llm.calls', n: 2 }, { topic: 'llm.calls', n: 1 }]);
    expect(e.stats()).toMatchObject({ sent: 5, buffered: 0, droppedFull: 0, droppedFailed: 0 });
  });
  test('a full buffer drops the oldest and counts it', () => {
    const e = new Emitter({ sink: fake(), maxBuffer: 3 });
    for (let i = 0; i < 5; i++) e.emit(rec(i));
    expect(e.stats()).toMatchObject({ buffered: 3, droppedFull: 2 });
  });
  test('a failed send drops its batch, counts it, prints it and does not throw', async () => {
    const lines: string[] = [];
    const e = new Emitter({ sink: fake(true), log: (s) => lines.push(s) });
    e.emit(rec(1));
    e.emit(rec(2));
    await e.flush();
    expect(e.stats()).toMatchObject({ droppedFailed: 2, sent: 0, lastError: 'send_failed' });
    expect(JSON.stringify(e.stats())).not.toContain('192.168');
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain('dropped 2');
  });
  test('emit returns at once while the sink hangs', () => {
    const hang: Sink = { send: () => new Promise(() => {}) };
    const e = new Emitter({ sink: hang });
    const t = performance.now();
    for (let i = 0; i < 100; i++) e.emit(rec(i));
    void e.flush();
    expect(performance.now() - t).toBeLessThan(50);
  });
});

describe('Tracker hook', () => {
  test('a throwing hook never fails the record', () => {
    const t = new Tracker({ line: () => {}, onRecord: () => { throw new Error('boom'); } });
    expect(t.record(rec(1))).toBe(true);
  });
  test('the hook sees each accepted record once and not a replay', () => {
    const seen: string[] = [];
    const t = new Tracker({ line: () => {}, onRecord: (r) => seen.push(r.id) });
    t.record(rec(1));
    t.record(rec(1));
    expect(seen).toEqual(['id1']);
  });
});

describe('emitterFromEnv', () => {
  test('with KAFKA_BROKERS unset or blank the feed is off', async () => {
    expect(await emitterFromEnv({})).toBeNull();
    expect(await emitterFromEnv({ KAFKA_BROKERS: ' , ' })).toBeNull();
  });
});

describe('saslFromEnv', () => {
  test('both set logs in, both unset does not, one alone is incomplete and turns the feed off', async () => {
    expect(saslFromEnv({ KAFKA_SASL_USERNAME: 'thalamus', KAFKA_SASL_PASSWORD: 'x' })).toEqual({ mechanism: 'scram-sha-512', username: 'thalamus', password: 'x' });
    expect(saslFromEnv({})).toBeNull();
    expect(saslFromEnv({ KAFKA_SASL_USERNAME: 'thalamus' })).toBe('incomplete');
    expect(saslFromEnv({ KAFKA_SASL_PASSWORD: 'x' })).toBe('incomplete');
    expect(await emitterFromEnv({ KAFKA_BROKERS: 'h:1', KAFKA_SASL_PASSWORD: 'x' })).toBeNull();
  });
});
