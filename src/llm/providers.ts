import { UsageError, type ProviderCall } from './types';

/** Ollama /api/chat. `think:false`, because a thinking Qwen3 spends its output limit on reasoning (see lab/ollama.ts). */
export function ollamaProvider(baseUrl: string, model: string, fetchImpl: typeof fetch = fetch, defaultNumCtx?: number): ProviderCall {
  return async (req, signal) => {
    const c = req.chat;
    const numCtx = c?.numCtx ?? req.numCtx ?? defaultNumCtx;
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/api/chat`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        ...(c?.format ? { format: c.format } : req.jsonSchema ? { format: req.jsonSchema } : {}),
        ...(c?.tools?.length ? { tools: c.tools } : {}),
        options: { num_predict: req.maxTokens ?? 512, ...(c ? { temperature: 0 } : {}), ...(numCtx ? { num_ctx: numCtx } : {}) },
        messages: c ? c.messages : [...(req.system ? [{ role: 'system', content: req.system }] : []), { role: 'user', content: req.prompt }],
      }),
    });
    if (!res.ok) throw new Error(`ollama answered ${res.status}`);
    const j = (await res.json()) as { message?: Record<string, unknown> & { content?: string }; done_reason?: string; prompt_eval_count?: number; eval_count?: number };
    // A chat caller needs the message to tell a tool call from an empty answer, so a 200 without one is a failure.
    if (c && !j.message) throw new Error('ollama answered 200 with no message');
    return { text: j.message?.content ?? '', ...(c && j.message ? { message: j.message } : {}), doneReason: j.done_reason, tokensIn: j.prompt_eval_count ?? 0, tokensOut: j.eval_count ?? 0 };
  };
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Anthropic Messages API for one hosted model (Haiku, Sonnet or Opus). The key comes from `getKey` at call
 * time, so a key that arrives from Vault after startup is used without a restart, and it is never logged.
 *
 * Thinking is on for these models and bills as output, so each call sets `output_config.effort`, `low` by
 * default. `max_tokens` covers thinking and the answer together. A reply with no text that stopped on
 * `max_tokens` or `refusal` is an error and not an empty success.
 */
export function anthropicProvider(getKey: () => string | null, model: string, effort: Effort | null = 'low', fetchImpl: typeof fetch = fetch): ProviderCall {
  return async (req, signal) => {
    const apiKey = getKey();
    if (!apiKey) throw new Error('anthropic key is not loaded from Vault');
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model,
        max_tokens: req.maxTokens ?? 1024,
        ...(effort ? { output_config: { effort } } : {}),
        // The system prompt is the stable prefix, so mark it cacheable. Under the model's minimum length this caches nothing and costs nothing.
        ...(req.system ? { system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }] } : {}),
        messages: [{ role: 'user', content: req.prompt }],
      }),
    });
    if (!res.ok) throw new Error(`anthropic answered ${res.status}`);
    const j = (await res.json()) as { content?: Array<{ type: string; text?: string }>; stop_reason?: string; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
    const text = (j.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    if (!text && (j.stop_reason === 'max_tokens' || j.stop_reason === 'refusal')) throw new UsageError(`anthropic stopped with ${j.stop_reason} and no text`, j.usage?.input_tokens ?? 0, j.usage?.output_tokens ?? 0, j.usage?.cache_read_input_tokens ?? 0, j.usage?.cache_creation_input_tokens ?? 0);
    return {
      text,
      doneReason: j.stop_reason,
      tokensIn: j.usage?.input_tokens ?? 0,
      tokensOut: j.usage?.output_tokens ?? 0,
      cacheReadTokens: j.usage?.cache_read_input_tokens ?? 0,
      cacheWriteTokens: j.usage?.cache_creation_input_tokens ?? 0,
    };
  };
}
