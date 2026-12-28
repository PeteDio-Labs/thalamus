/** Shared shapes for the model queue and the call tracker (PET llm-gateway). */
export type Provider = 'ollama' | 'haiku' | 'sonnet' | 'opus' | 'codex';

/** The hosted lanes. They share one monthly cap, because they draw on one credit balance. */
export const HOSTED: readonly Provider[] = ['haiku', 'sonnet', 'opus'];

export interface LlmRequest {
  /** Who asked: a stable name such as `triage`, `incident-explainer`, `lab-agent`. */
  caller: string;
  provider: Provider;
  system?: string;
  prompt: string;
  /** Caller's own id. The same id replays to the same audit record id, so a retry does not double count. */
  requestId?: string;
  /** Lower runs first. Alerts use 0, background jobs use 5. */
  priority?: number;
  maxTokens?: number;
  /** A longer deadline than the provider's, set only by code inside the service: no HTTP route reads it. */
  timeoutMs?: number;
  /** Follows one event across services (the x-trace-id header). Falls back to `requestId`. Logged, never used for auth. */
  traceId?: string;
  /** Ollama only: run on this lane (see LLM_OLLAMA_LANES) and on no other, with no failover. For benchmarks. */
  lane?: string;
  /** Ollama only: the context window for a plain prompt. A chat request sets it in `chat.numCtx`. */
  numCtx?: number;
  /** A job class (`cortex/fast`, see src/jobs.ts). It fills priority, maxTokens, numCtx and idempotent where the request left them unset. */
  job?: string;
  /** Safe to run twice. A timeout then retries once, as a second audited call. Without it a timeout propagates. */
  idempotent?: boolean;
  /** Ollama only: a JSON schema the reply must follow, passed through as Ollama's `format`. */
  jsonSchema?: Record<string, unknown>;
  /** Ollama only: in render mode, borrow the spare card for this call instead of waiting for the render to end. */
  now?: boolean;
  /** Set by the gateway once the card is borrowed. */
  lent?: boolean;
  /** Set by the gateway on a hosted stand-in for a `format: "json"` chat: the answer is one JSON object or the call fails. */
  jsonOnly?: boolean;
  /** A chat-shaped request (Ollama only): messages, tools and a JSON format. When set, `prompt` is ignored. */
  chat?: ChatInput;
}

/** What lab-agent's tool loop sends. Messages and tools are Ollama's own shapes, passed through untouched. */
export interface ChatInput {
  messages: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  format?: 'json' | Record<string, unknown>;
  numCtx?: number;
}

export type CallResult = 'ok' | 'error' | 'timeout' | 'budget_blocked' | 'queue_full';

/** One audited call. Hashes stand in for the text: the audit never stores a prompt or a response. */
export interface CallRecord {
  id: string;
  at: string;
  caller: string;
  provider: Provider;
  model: string;
  /** The Ollama lane that served the call. Absent on hosted calls and on records written before the pool. */
  lane?: string;
  /** The id that ties this call to the alert or request that caused it (PET-1081). */
  traceId?: string;
  /** Every Ollama or Cortex lane the call tried, in order. More than one means a failover. */
  hops?: string[];
  /** The job class, when the caller named one. */
  job?: string;
  /** The Anthropic batch a record came from. Only the batch lane sets it. */
  batchId?: string;
  /** True on the second attempt of an idempotent call whose first attempt timed out. */
  retry?: boolean;
  promptHash: string;
  responseHash: string;
  promptChars: number;
  responseChars: number;
  tokensIn: number;
  tokensOut: number;
  /** Prompt-cache tokens billed apart from `tokensIn`. Absent on records written before caching. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  queueMs: number;
  latencyMs: number;
  result: CallResult;
  error?: string;
}

export interface ProviderReply {
  text: string;
  /** Ollama's reply message, with any tool_calls, for a chat request. */
  message?: Record<string, unknown>;
  doneReason?: string;
  /** The Ollama or Cortex lane that answered. */
  lane?: string;
  hops?: string[];
  /** The model that answered, when Cortex is on. */
  model?: string;
  tokensIn: number;
  tokensOut: number;
  /** Anthropic prompt-cache tokens. `tokensIn` excludes them. Absent means none. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** A provider failure that still billed tokens. The gateway records the cost, so a max_tokens stop is not free. */
export class UsageError extends Error {
  constructor(message: string, readonly tokensIn: number, readonly tokensOut: number, readonly cacheReadTokens = 0, readonly cacheWriteTokens = 0) {
    super(message);
  }
}

export type ProviderCall = (req: LlmRequest, signal: AbortSignal) => Promise<ProviderReply>;
