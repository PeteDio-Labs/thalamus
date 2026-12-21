import { identify, type CallerAuth, type Identity } from "./callers";
import type { Gateway, LinkStatus, Tracker } from "./llm";

export interface Llm {
  gateway: Gateway;
  tracker: Tracker;
  /** Bearer for POST /v1/ask. Empty refuses every request. */
  askToken: string;
  /** Per-caller bearers (LLM_CALLER_TOKENS). A matching token fixes the audit `caller`. */
  callers?: CallerAuth;
  capUsd: number;
  /** The latest link report, or null before the first probe. */
  links?: () => LinkStatus | null;
}

const FIELDS = new Set(["caller", "provider", "system", "prompt", "requestId", "priority", "maxTokens", "lane", "numCtx"]);
const CALLER = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * Resolve the bearer to an identity, or answer 401. A per-caller token fixes the caller: a body `caller`
 * that names another one is a 403, and an omitted one takes the token's. The legacy shared token trusts the body.
 */
function authenticate(req: Request, llm: Llm): Identity | null {
  return identify(req, llm.callers, llm.askToken);
}

function callerFor(id: Identity, bodyCaller: unknown, callers?: CallerAuth): { caller: string } | { error: Response } {
  if (id.kind === "legacy") {
    // A name that has its own token is reachable only with that token, so the shared token cannot borrow it.
    if (typeof bodyCaller === "string" && callers?.entries.some((e) => e.caller === bodyCaller)) return { error: Response.json({ error: "this caller has its own token" }, { status: 403 }) };
    return typeof bodyCaller === "string" && CALLER.test(bodyCaller) ? { caller: bodyCaller } : { error: Response.json({ error: "caller must match [a-z0-9-], 1-40 chars" }, { status: 400 }) };
  }
  if (bodyCaller !== undefined && bodyCaller !== id.caller) return { error: Response.json({ error: "caller does not match the token" }, { status: 403 }) };
  return { caller: id.caller };
}

/** POST /v1/ask. Unknown fields are refused. The reply carries the audit record, not only the text. */
export async function handleAsk(req: Request, llm: Llm): Promise<Response> {
  const id = authenticate(req, llm);
  if (!id) return Response.json({ error: "unauthorized" }, { status: 401 });
  let b: Record<string, unknown>;
  try {
    b = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400 });
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) return Response.json({ error: "body must be an object" }, { status: 400 });
  const unknown = Object.keys(b).filter((k) => !FIELDS.has(k));
  if (unknown.length) return Response.json({ error: `unknown field: ${unknown[0]}` }, { status: 400 });
  const who = callerFor(id, b.caller, llm.callers);
  if ("error" in who) return who.error;
  if (b.provider !== "ollama" && b.provider !== "haiku" && b.provider !== "sonnet" && b.provider !== "opus") return Response.json({ error: "provider must be ollama, haiku, sonnet or opus" }, { status: 400 });
  if (typeof b.prompt !== "string" || !b.prompt || b.prompt.length > 20_000) return Response.json({ error: "prompt must be 1-20000 chars" }, { status: 400 });
  if (b.system !== undefined && (typeof b.system !== "string" || b.system.length > 8_000)) return Response.json({ error: "system must be a string under 8000 chars" }, { status: 400 });
  if (b.requestId !== undefined && (typeof b.requestId !== "string" || b.requestId.length > 100)) return Response.json({ error: "requestId must be a string under 100 chars" }, { status: 400 });
  const num = (v: unknown, lo: number, hi: number) => v === undefined || (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi);
  if (!num(b.priority, 0, 9)) return Response.json({ error: "priority must be 0-9" }, { status: 400 });
  if (!num(b.maxTokens, 1, 2048)) return Response.json({ error: "maxTokens must be 1-2048" }, { status: 400 });
  if (b.lane !== undefined && (typeof b.lane !== "string" || !/^[\w.-]{1,40}$/.test(b.lane))) return Response.json({ error: "lane must match [A-Za-z0-9_.-], 1-40 chars" }, { status: 400 });
  if (!num(b.numCtx, 2048, 32768)) return Response.json({ error: "numCtx must be 2048-32768" }, { status: 400 });
  const r = await llm.gateway.ask({
    caller: who.caller,
    provider: b.provider,
    prompt: b.prompt,
    lane: b.lane as string | undefined,
    numCtx: b.numCtx as number | undefined,
    system: b.system as string | undefined,
    requestId: b.requestId as string | undefined,
    priority: b.priority as number | undefined,
    maxTokens: b.maxTokens as number | undefined,
  });
  return Response.json({ ok: r.ok, text: r.text, record: r.record }, { status: r.ok ? 200 : r.record.result === "budget_blocked" ? 429 : 502 });
}

const CHAT_FIELDS = new Set(["caller", "messages", "tools", "format", "numCtx", "requestId", "priority", "maxTokens"]);
const CHAT_MAX_BYTES = 200_000;

/**
 * POST /v1/chat. For lab-agent's tool loop: Ollama-shaped messages and tools, run on the local model only.
 * The caller never picks the model, and a request over 200 KB or with more than 200 messages is refused.
 */
export async function handleChat(req: Request, llm: Llm): Promise<Response> {
  const id = authenticate(req, llm);
  if (!id) return Response.json({ error: "unauthorized" }, { status: 401 });
  const raw = await req.text();
  if (Buffer.byteLength(raw) > CHAT_MAX_BYTES) return Response.json({ error: "body over 200 KB" }, { status: 413 });
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400 });
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) return Response.json({ error: "body must be an object" }, { status: 400 });
  const unknown = Object.keys(b).filter((k) => !CHAT_FIELDS.has(k));
  if (unknown.length) return Response.json({ error: `unknown field: ${unknown[0]}` }, { status: 400 });
  const who = callerFor(id, b.caller, llm.callers);
  if ("error" in who) return who.error;
  const objs = (v: unknown, max: number) => Array.isArray(v) && v.length <= max && v.every((x) => x && typeof x === "object" && !Array.isArray(x));
  if (!objs(b.messages, 200) || (b.messages as unknown[]).length === 0) return Response.json({ error: "messages must be 1-200 objects" }, { status: 400 });
  if (b.tools !== undefined && !objs(b.tools, 50)) return Response.json({ error: "tools must be up to 50 objects" }, { status: 400 });
  if (b.format !== undefined && b.format !== "json") return Response.json({ error: "format must be json" }, { status: 400 });
  if (b.requestId !== undefined && (typeof b.requestId !== "string" || b.requestId.length > 100)) return Response.json({ error: "requestId must be a string under 100 chars" }, { status: 400 });
  const num = (v: unknown, lo: number, hi: number) => v === undefined || (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi);
  if (!num(b.priority, 0, 9)) return Response.json({ error: "priority must be 0-9" }, { status: 400 });
  if (!num(b.maxTokens, 1, 4096)) return Response.json({ error: "maxTokens must be 1-4096" }, { status: 400 });
  if (!num(b.numCtx, 2048, 32768)) return Response.json({ error: "numCtx must be 2048-32768" }, { status: 400 });
  const r = await llm.gateway.ask({
    caller: who.caller,
    provider: "ollama",
    prompt: "",
    requestId: b.requestId as string | undefined,
    priority: b.priority as number | undefined,
    maxTokens: b.maxTokens as number | undefined,
    chat: { messages: b.messages as Array<Record<string, unknown>>, tools: b.tools as Array<Record<string, unknown>> | undefined, format: b.format as "json" | undefined, numCtx: b.numCtx as number | undefined },
  });
  const m = r.message as { tool_calls?: unknown } | undefined;
  return Response.json(
    { ok: r.ok, text: r.text, toolCalls: m?.tool_calls ?? [], doneReason: r.doneReason ?? null, tokensIn: r.record.tokensIn, tokensOut: r.record.tokensOut, record: r.record },
    { status: r.ok ? 200 : 502 },
  );
}
