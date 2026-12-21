import { describe, expect, test } from 'bun:test';
import { anthropicProvider, ollamaProvider } from './providers';

describe('ollamaProvider chat', () => {
  test('sends messages, tools, format and num_ctx, and returns the reply message', async () => {
    let sent: Record<string, unknown> = {};
    const f = (async (_u: unknown, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 't', arguments: {} } }] }, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2 });
    }) as unknown as typeof fetch;
    const r = await ollamaProvider('http://o:11434', 'qwen3:8b', f)(
      { caller: 'c', provider: 'ollama', prompt: '', maxTokens: 100, chat: { messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function' }], format: 'json', numCtx: 8192 } },
      new AbortController().signal,
    );
    expect(sent).toMatchObject({ model: 'qwen3:8b', think: false, format: 'json', tools: [{ type: 'function' }], options: { num_predict: 100, num_ctx: 8192, temperature: 0 } });
    expect(r.message?.tool_calls).toHaveLength(1);
    expect(r.tokensIn).toBe(4);
  });
  test('a plain prompt still sends system and user messages', async () => {
    let sent: { messages?: unknown[] } = {};
    const f = (async (_u: unknown, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ message: { content: 'ok' } });
    }) as unknown as typeof fetch;
    const r = await ollamaProvider('http://o', 'm', f)({ caller: 'c', provider: 'ollama', system: 's', prompt: 'p' }, new AbortController().signal);
    expect(sent.messages).toHaveLength(2);
    expect(r.message).toBeUndefined();
  });
  test('a plain prompt sends num_ctx when the request sets numCtx', async () => {
    let sent: { options?: Record<string, unknown> } = {};
    const f = (async (_u: unknown, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ message: { content: 'ok' } });
    }) as unknown as typeof fetch;
    await ollamaProvider('http://o', 'm', f)({ caller: 'c', provider: 'ollama', prompt: 'p', numCtx: 8192 }, new AbortController().signal);
    expect(sent.options).toMatchObject({ num_ctx: 8192 });
  });
  test('a chat reply with no message is an error, not an empty success', async () => {
    const f = (async () => Response.json({ done: true })) as unknown as typeof fetch;
    await expect(
      ollamaProvider('http://o', 'm', f)({ caller: 'c', provider: 'ollama', prompt: '', chat: { messages: [{ role: 'user', content: 'hi' }] } }, new AbortController().signal),
    ).rejects.toThrow('no message');
  });
});

describe('anthropicProvider', () => {
  const req = { caller: 'c', provider: 'haiku', prompt: 'p', system: 's', maxTokens: 300 } as const;
  test('sends the key from the holder, the effort, and only the text blocks come back', async () => {
    let sent: Record<string, unknown> = {};
    let headers: Record<string, string> = {};
    const f = (async (_u: unknown, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      headers = init.headers as Record<string, string>;
      return Response.json({ content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } });
    }) as unknown as typeof fetch;
    const r = await anthropicProvider(() => 'key-1', 'claude-haiku-5-5', 'low', f)(req, new AbortController().signal);
    expect(r).toMatchObject({ text: 'hi', tokensIn: 7, tokensOut: 3, cacheReadTokens: 5, cacheWriteTokens: 2 });
    expect(sent).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 300, output_config: { effort: 'low' }, system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }] });
    expect(headers['x-api-key']).toBe('key-1');
  });
  test('no key yet is an error that names Vault and does not call Anthropic', async () => {
    let called = false;
    const f = (async () => { called = true; return Response.json({}); }) as unknown as typeof fetch;
    await expect(anthropicProvider(() => null, 'm', 'low', f)(req, new AbortController().signal)).rejects.toThrow('Vault');
    expect(called).toBe(false);
  });
  test('an empty reply that stopped on max_tokens or refusal is an error', async () => {
    for (const stop of ['max_tokens', 'refusal']) {
      const f = (async () => Response.json({ content: [{ type: 'thinking' }], stop_reason: stop, usage: {} })) as unknown as typeof fetch;
      await expect(anthropicProvider(() => 'k', 'm', 'low', f)(req, new AbortController().signal)).rejects.toThrow(stop);
    }
  });
  test('a non-200 is an error', async () => {
    const f = (async () => new Response('', { status: 429 })) as unknown as typeof fetch;
    await expect(anthropicProvider(() => 'k', 'm', 'low', f)(req, new AbortController().signal)).rejects.toThrow('429');
  });
});
