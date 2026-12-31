import { DEFERRED } from "./llm/gateway";
import type { LaterQueue } from "./later";
import type { LlmRequest } from "./llm/types";
import { identify, mayClaim, type CallerAuth, type Identity } from "./callers";
import { traceFrom, traceHeaders } from "./trace";
import type { Batcher, Gateway, LinkStatus, Tracker } from "./llm";
import { callId, sha } from "./llm/tracker";
import { HOSTED, type CallRecord } from "./llm/types";
import type { Cortex, Override } from "./cortex/cortex";
import type { CoderAuth } from "./cortex/openai";
import { JOB_NAME } from "./jobs";
import type { SharedUse } from "./sharedUse";

export interface Llm {
  gateway: Gateway;
  tracker: Tracker;
  /** Bearer for POST /v1/ask. Empty refuses every request. */
  askToken: string;
  /** Per-caller bearers (LLM_CALLER_TOKENS). A matching token fixes the audit `caller`. */
  callers?: CallerAuth;
  /** Counts the requests that used `askToken`. */
  sharedUse?: SharedUse;
  capUsd: number;
  /** Jobs left for later. */
  later?: LaterQueue;
  /** The hosted batch lane, present when the hosted lanes are on. */
  batcher?: Batcher;
  /** The latest link report, or null before the first probe. */
  links?: () => LinkStatus | null;
  /** The GPU pool, when LLM_CORTEX_LANES is set. */
  cortex?: Cortex;
  coderAuth?: CoderAuth;
}

const FIELDS = new Set(["caller", "provider", "system", "prompt", "requestId", "priority", "maxTokens", "lane", "numCtx", "job", "idempotent", "jsonSchema", "later", "now"]);
const CALLER = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * Resolve the bearer to an identity, or answer 401. A per-caller token fixes the caller: a body `caller`
 * that names one the token may not claim (its own name or an alias) is a 403, and an omitted one takes the
 * token's. The legacy shared token trusts the body.
 */
function authenticate(req: Request, llm: Llm): Identity | null {
  return identify(req, llm.callers, llm.askToken);
}

function noteShared(llm: Llm, id: Identity, route: string, caller = "-"): void {
  if (id.kind === "legacy") llm.sharedUse?.note(route, caller);
}

function callerFor(id: Identity, bodyCaller: unknown, callers?: CallerAuth): { caller: string } | { error: Response } {
  if (id.kind === "legacy") {
    // A name that has its own token is reachable only with that token, so the shared token cannot borrow it.
    if (typeof bodyCaller === "string" && (callers?.entries.some((e) => e.caller === bodyCaller) || callers?.aliases?.has(bodyCaller))) return { error: Response.json({ error: "this caller has its own token" }, { status: 403 }) };
    return typeof bodyCaller === "string" && CALLER.test(bodyCaller) ? { caller: bodyCaller } : { error: Response.json({ error: "caller must match [a-z0-9-], 1-40 chars" }, { status: 400 }) };
  }
  if (bodyCaller === undefined) return { caller: id.caller };
  if (typeof bodyCaller !== "string" || !mayClaim(callers, id.caller, bodyCaller)) return { error: Response.json({ error: "caller does not match the token" }, { status: 403 }) };
  return { caller: bodyCaller };
}


/** Validates the fields both routes share: `job`, `idempotent` and an object `jsonSchema`. Returns an error response or null. */
function jobFields(b: Record<string, unknown>, schema: boolean): Response | null {
  if (b.job !== undefined && (typeof b.job !== "string" || !JOB_NAME.test(b.job))) return Response.json({ error: "job must be a class name such as cortex/fast" }, { status: 400 });
  if (b.idempotent !== undefined && typeof b.idempotent !== "boolean") return Response.json({ error: "idempotent must be true or false" }, { status: 400 });
  if (b.now !== undefined && typeof b.now !== "boolean") return Response.json({ error: "now must be true or false" }, { status: 400 });
  if (schema && b.jsonSchema !== undefined && (!b.jsonSchema || typeof b.jsonSchema !== "object" || Array.isArray(b.jsonSchema) || JSON.stringify(b.jsonSchema).length > 20_000)) return Response.json({ error: "jsonSchema must be an object under 20 KB" }, { status: 400 });
  return null;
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
  noteShared(llm, id, "/v1/ask", who.caller);
  if (b.provider !== "ollama" && b.provider !== "haiku" && b.provider !== "sonnet" && b.provider !== "opus") return Response.json({ error: "provider must be ollama, haiku, sonnet or opus" }, { status: 400 });
  // A local model costs nothing per token, so it takes a prompt up to a 16K to 32K window (PET-1237). Hosted stays short.
  const maxPrompt = b.provider === "ollama" ? 60_000 : 20_000;
  if (typeof b.prompt !== "string" || !b.prompt || b.prompt.length > maxPrompt) return Response.json({ error: `prompt must be 1-${maxPrompt} chars` }, { status: 400 });
  if (b.system !== undefined && (typeof b.system !== "string" || b.system.length > 8_000)) return Response.json({ error: "system must be a string under 8000 chars" }, { status: 400 });
  if (b.requestId !== undefined && (typeof b.requestId !== "string" || b.requestId.length > 100)) return Response.json({ error: "requestId must be a string under 100 chars" }, { status: 400 });
  const num = (v: unknown, lo: number, hi: number) => v === undefined || (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi);
  if (!num(b.priority, 0, 9)) return Response.json({ error: "priority must be 0-9" }, { status: 400 });
  if (!num(b.maxTokens, 1, 2048)) return Response.json({ error: "maxTokens must be 1-2048" }, { status: 400 });
  if (b.lane !== undefined && (typeof b.lane !== "string" || !/^[\w.-]{1,40}$/.test(b.lane))) return Response.json({ error: "lane must match [A-Za-z0-9_.-], 1-40 chars" }, { status: 400 });
  if (!num(b.numCtx, 2048, 32768)) return Response.json({ error: "numCtx must be 2048-32768" }, { status: 400 });
  const bad = jobFields(b, true);
  if (bad) return bad;
  if (b.later !== undefined && typeof b.later !== "boolean") return Response.json({ error: "later must be true or false" }, { status: 400 });
  if (b.later && b.now) return Response.json({ error: "a job is for now or for later" }, { status: 400 });
  if (b.later && (b.provider !== "ollama" || !llm.later)) return Response.json({ error: "later applies to ollama only" }, { status: 400 });
  const call: LlmRequest = {
    caller: who.caller,
    provider: b.provider,
    job: b.job as string | undefined,
    idempotent: b.idempotent as boolean | undefined,
    now: b.now as boolean | undefined,
    jsonSchema: b.jsonSchema as Record<string, unknown> | undefined,
    prompt: b.prompt,
    lane: b.lane as string | undefined,
    numCtx: b.numCtx as number | undefined,
    system: b.system as string | undefined,
    requestId: b.requestId as string | undefined,
    traceId: traceFrom(req),
    priority: b.priority as number | undefined,
    maxTokens: b.maxTokens as number | undefined,
  };
  if (b.later) {
    const jobId = llm.later!.add(call, ownerOf(id));
    return jobId ? Response.json({ ok: true, queued: true, id: jobId }, { status: 202 }) : Response.json({ error: "the queue is full" }, { status: 429 });
  }
  const r = await llm.gateway.ask(call);
  const deferred = !r.ok && r.record.error?.startsWith(DEFERRED);
  return Response.json({ ok: r.ok, text: r.text, record: r.record }, { status: r.ok ? 200 : deferred ? 503 : r.record.result === "budget_blocked" ? 429 : 502, headers: { ...traceHeaders(r.record.traceId), ...(deferred ? { "retry-after": "600" } : {}) } });
}

const CHAT_FIELDS = new Set(["caller", "messages", "tools", "format", "numCtx", "requestId", "priority", "maxTokens", "job", "idempotent", "now"]);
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
  noteShared(llm, id, "/v1/chat", who.caller);
  const objs = (v: unknown, max: number) => Array.isArray(v) && v.length <= max && v.every((x) => x && typeof x === "object" && !Array.isArray(x));
  if (!objs(b.messages, 200) || (b.messages as unknown[]).length === 0) return Response.json({ error: "messages must be 1-200 objects" }, { status: 400 });
  if (b.tools !== undefined && !objs(b.tools, 50)) return Response.json({ error: "tools must be up to 50 objects" }, { status: 400 });
  // `format` is the word json or a JSON schema object, which Ollama enforces (Pulse skills use it).
  const schemaOk = b.format && typeof b.format === "object" && !Array.isArray(b.format) && JSON.stringify(b.format).length <= 20_000;
  if (b.format !== undefined && b.format !== "json" && !schemaOk) return Response.json({ error: "format must be json or a JSON schema object under 20 KB" }, { status: 400 });
  const badJob = jobFields(b, false);
  if (badJob) return badJob;
  if (b.requestId !== undefined && (typeof b.requestId !== "string" || b.requestId.length > 100)) return Response.json({ error: "requestId must be a string under 100 chars" }, { status: 400 });
  const num = (v: unknown, lo: number, hi: number) => v === undefined || (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi);
  if (!num(b.priority, 0, 9)) return Response.json({ error: "priority must be 0-9" }, { status: 400 });
  if (!num(b.maxTokens, 1, 4096)) return Response.json({ error: "maxTokens must be 1-4096" }, { status: 400 });
  if (!num(b.numCtx, 2048, 32768)) return Response.json({ error: "numCtx must be 2048-32768" }, { status: 400 });
  const r = await llm.gateway.ask({
    caller: who.caller,
    provider: "ollama",
    job: b.job as string | undefined,
    idempotent: b.idempotent as boolean | undefined,
    now: b.now as boolean | undefined,
    prompt: "",
    requestId: b.requestId as string | undefined,
    traceId: traceFrom(req),
    priority: b.priority as number | undefined,
    maxTokens: b.maxTokens as number | undefined,
    chat: { messages: b.messages as Array<Record<string, unknown>>, tools: b.tools as Array<Record<string, unknown>> | undefined, format: b.format as "json" | Record<string, unknown> | undefined, numCtx: b.numCtx as number | undefined },
  });
  const m = r.message as { tool_calls?: unknown } | undefined;
  const deferred = !r.ok && r.record.error?.startsWith(DEFERRED);
  return Response.json(
    { ok: r.ok, text: r.text, toolCalls: m?.tool_calls ?? [], doneReason: r.doneReason ?? null, tokensIn: r.record.tokensIn, tokensOut: r.record.tokensOut, record: r.record },
    { status: r.ok ? 200 : deferred ? 503 : 502, headers: { ...traceHeaders(r.record.traceId), ...(deferred ? { "retry-after": "600" } : {}) } },
  );
}

/** GET /v1/cortex. The pool's status for a service caller (the lab MCP's cortex_status). Same bearer and body as the Access route. */
export function handleCortexStatus(req: Request, llm: Llm): Response {
  const id = authenticate(req, llm);
  if (!id) return Response.json({ error: "unauthorized" }, { status: 401 });
  noteShared(llm, id, "/v1/cortex");
  return Response.json(llm.cortex!.status());
}

/** GET /v1/render. One read for "how far is the render": `/render status` and the lab MCP both use it. Same bearer as /v1/ask. */
export async function handleRender(req: Request, llm: Llm): Promise<Response> {
  const id = authenticate(req, llm);
  if (!id) return Response.json({ error: "unauthorized" }, { status: 401 });
  noteShared(llm, id, "/v1/render");
  const jobs = llm.later?.list() ?? [];
  const count = (status: string) => jobs.filter((j) => j.status === status).length;
  return Response.json({ ...(await llm.cortex!.renderView()), queue: llm.later ? { waiting: count("waiting"), running: count("running") } : null });
}

/** Who queued a job. Tagged, so no caller's name can match the legacy token. */
const ownerOf = (id: Identity): string => (id.kind === "legacy" ? "legacy" : `caller:${id.caller}`);

/** GET /v1/queue lists the jobs left for later, without prompts or answers. GET /v1/queue/<id> gives its owner the answer. */
export function handleQueue(req: Request, llm: Llm, jobId?: string): Response {
  const id = authenticate(req, llm);
  if (!id) return Response.json({ error: "unauthorized" }, { status: 401 });
  noteShared(llm, id, "/v1/queue");
  if (!jobId) return Response.json({ jobs: llm.later?.list() ?? [] });
  const job = llm.later?.get(jobId);
  if (!job) return Response.json({ error: "no such job: it ran more than a day ago, or the gateway restarted" }, { status: 404 });
  if (job.owner !== ownerOf(id)) return Response.json({ error: "another caller queued this job" }, { status: 403 });
  const rest: Partial<typeof job> = { ...job };
  delete rest.owner;
  return Response.json(rest);
}

/** POST /v1/mode. Force the pool into `coding` or `normal` for 1-480 minutes, or hand it back with `auto`. Same bearer as /v1/ask. */
export async function handleMode(req: Request, llm: Llm): Promise<Response> {
  const id = authenticate(req, llm);
  if (!id) return Response.json({ error: "unauthorized" }, { status: 401 });
  noteShared(llm, id, "/v1/mode");
  let b: Record<string, unknown>;
  try {
    b = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400 });
  }
  const unknown = Object.keys(b ?? {}).filter((k) => k !== "mode" && k !== "minutes");
  if (!b || typeof b !== "object" || Array.isArray(b) || unknown.length) return Response.json({ error: unknown.length ? `unknown field: ${unknown[0]}` : "body must be an object" }, { status: 400 });
  if (b.mode !== "coding" && b.mode !== "normal" && b.mode !== "render" && b.mode !== "auto") return Response.json({ error: "mode must be coding, normal, render or auto" }, { status: 400 });
  if (b.minutes !== undefined && !(Number.isInteger(b.minutes) && (b.minutes as number) >= 1 && (b.minutes as number) <= 480)) return Response.json({ error: "minutes must be 1-480" }, { status: 400 });
  if (b.mode === "render") {
    if (!(await llm.cortex!.renderAll((b.minutes as number | undefined) ?? 480))) return Response.json({ error: "no renderer is configured (LLM_RENDER_STATUS_URL)" }, { status: 409 });
  } else {
    await llm.cortex!.endRenderAll();
    llm.cortex!.setOverride(b.mode as Override, b.minutes as number | undefined);
  }
  return Response.json(llm.cortex!.status());
}

/**
 * POST /v1/batch submits up to 100 requests to the Message Batches API at half price. GET /v1/batch/<id> returns the
 * status, and the texts once the batch has ended (then once only: the cost is recorded on that read). After a gateway
 * restart, add `?caller=<name>&provider=<haiku|sonnet|opus>` so the read still records its cost.
 */
export async function handleBatch(req: Request, llm: Llm, pathname: string): Promise<Response> {
  const id0 = authenticate(req, llm);
  if (!id0) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (!llm.batcher) return Response.json({ error: "the hosted lanes are off" }, { status: 404 });
  if (req.method === "GET" && pathname.startsWith("/v1/batch/")) {
    let id = "";
    try {
      id = decodeURIComponent(pathname.slice("/v1/batch/".length));
    } catch {
      return Response.json({ error: "bad batch id" }, { status: 400 });
    }
    if (!/^[\w.-]{1,100}$/.test(id)) return Response.json({ error: "bad batch id" }, { status: 400 });
    const q = new URL(req.url).searchParams;
    const asked = q.get("caller");
    if (id0.kind === "caller" && asked && !mayClaim(llm.callers, id0.caller, asked)) return Response.json({ error: "caller does not match the token" }, { status: 403 });
    const caller = id0.kind === "caller" ? (asked ?? id0.caller) : asked;
    const provider = q.get("provider");
    const hint = caller && CALLER.test(caller) && (provider === "haiku" || provider === "sonnet" || provider === "opus") ? { caller, provider: provider as "haiku" | "sonnet" | "opus" } : undefined;
    // The query names the caller unchecked, so a name that has its own token is not counted as its holder.
    const owned = llm.callers?.entries.some((e) => e.caller === asked) || (asked !== null && llm.callers?.aliases?.has(asked));
    noteShared(llm, id0, "/v1/batch", asked && CALLER.test(asked) && !owned ? asked : "-");
    // A per-caller token reads its own batches and its aliases'. The shared token cannot read a batch of a caller that has its own token.
    const mayRead = (owner: string) => (id0.kind === "caller" ? mayClaim(llm.callers, id0.caller, owner) : !(llm.callers?.entries.some((e) => e.caller === owner) || llm.callers?.aliases?.has(owner)));
    const r = await llm.batcher.fetch(id, hint, mayRead);
    return Response.json(r.ok ? r : { error: r.error }, { status: r.ok ? 200 : r.status });
  }
  if (req.method !== "POST" || pathname !== "/v1/batch") return Response.json({ error: "not found" }, { status: 404 });
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 1_000_000) return Response.json({ error: "body over 1 MB" }, { status: 413 });
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400 });
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) return Response.json({ error: "body must be an object" }, { status: 400 });
  const unknown = Object.keys(b).filter((k) => k !== "caller" && k !== "provider" && k !== "requests");
  if (unknown.length) return Response.json({ error: `unknown field: ${unknown[0]}` }, { status: 400 });
  const who = callerFor(id0, b.caller, llm.callers);
  if ("error" in who) return who.error;
  noteShared(llm, id0, "/v1/batch", who.caller);
  if (b.provider !== "haiku" && b.provider !== "sonnet" && b.provider !== "opus") return Response.json({ error: "provider must be haiku, sonnet or opus" }, { status: 400 });
  if (!Array.isArray(b.requests) || b.requests.length < 1 || b.requests.length > 100) return Response.json({ error: "requests must be 1-100 objects" }, { status: 400 });
  const items = [] as Array<{ id: string; prompt: string; system?: string; maxTokens?: number }>;
  for (const r of b.requests as Array<Record<string, unknown>>) {
    if (!r || typeof r !== "object") return Response.json({ error: "each request must be an object" }, { status: 400 });
    const bad = Object.keys(r).find((k) => !["id", "prompt", "system", "maxTokens"].includes(k));
    if (bad) return Response.json({ error: `unknown request field: ${bad}` }, { status: 400 });
    if (typeof r.id !== "string" || !/^[\w-]{1,64}$/.test(r.id)) return Response.json({ error: "request id must match [A-Za-z0-9_-], 1-64 chars" }, { status: 400 });
    if (typeof r.prompt !== "string" || !r.prompt || r.prompt.length > 20_000) return Response.json({ error: "prompt must be 1-20000 chars" }, { status: 400 });
    if (r.system !== undefined && (typeof r.system !== "string" || r.system.length > 8_000)) return Response.json({ error: "system must be a string under 8000 chars" }, { status: 400 });
    if (r.maxTokens !== undefined && (!Number.isInteger(r.maxTokens) || (r.maxTokens as number) < 1 || (r.maxTokens as number) > 4096)) return Response.json({ error: "maxTokens must be 1-4096" }, { status: 400 });
    items.push({ id: r.id, prompt: r.prompt, system: r.system as string | undefined, maxTokens: r.maxTokens as number | undefined });
  }
  const r = await llm.batcher.submit(who.caller, b.provider, items);
  return Response.json(r.ok ? r : { error: r.error }, { status: r.ok ? 202 : r.status });
}

const RECORD_FIELDS = new Set(["caller", "model", "effort", "seconds", "result", "requestId"]);

/**
 * POST /v1/record (PET-1214). Records one model call that Thalamus did not run, such as a Codex review on 248,
 * so the monitoring that reads Thalamus sees it. It writes the call tracker and runs no model. The record
 * carries no text, no tokens and no cost, and provider `codex` is outside the hosted cap.
 */
export async function handleRecord(req: Request, llm: Llm): Promise<Response> {
  const id = authenticate(req, llm);
  if (!id) return Response.json({ error: "unauthorized" }, { status: 401 });
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 4_096) return Response.json({ error: "body over 4 KB" }, { status: 413 });
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400 });
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) return Response.json({ error: "body must be an object" }, { status: 400 });
  const unknown = Object.keys(b).filter((k) => !RECORD_FIELDS.has(k));
  if (unknown.length) return Response.json({ error: `unknown field: ${unknown[0]}` }, { status: 400 });
  // A per-caller token fixes the caller, as on /v1/ask: a body that names another one is a 403.
  const who = callerFor(id, b.caller, llm.callers);
  if ("error" in who) return who.error;
  noteShared(llm, id, "/v1/record", who.caller);
  if (typeof b.model !== "string" || !/^[\w.-]{1,60}$/.test(b.model)) return Response.json({ error: "model must match [A-Za-z0-9_.-], 1-60 chars" }, { status: 400 });
  if (b.effort !== "low" && b.effort !== "medium" && b.effort !== "high") return Response.json({ error: "effort must be low, medium or high" }, { status: 400 });
  if (typeof b.seconds !== "number" || !Number.isFinite(b.seconds) || b.seconds < 0 || b.seconds > 7200) return Response.json({ error: "seconds must be 0-7200" }, { status: 400 });
  if (b.result !== "ok" && b.result !== "error" && b.result !== "timeout" && b.result !== "rate_limited") return Response.json({ error: "result must be ok, error, timeout or rate_limited" }, { status: 400 });
  if (typeof b.requestId !== "string" || !b.requestId || b.requestId.length > 100) return Response.json({ error: "requestId must be a string of 1-100 chars" }, { status: 400 });
  const r: CallRecord = {
    // The id carries the provider, so a hosted call that reuses this caller and request id is never dropped as a replay.
    id: callId(`codex:${who.caller}`, b.requestId),
    at: new Date().toISOString(),
    caller: who.caller,
    provider: "codex",
    model: `${b.model}:${b.effort}`,
    promptHash: sha("external"),
    responseHash: sha("external"),
    promptChars: 0,
    responseChars: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    queueMs: 0,
    latencyMs: Math.round(b.seconds * 1000),
    // A rate-limited run is an error to the tracker; the reason rides in `error`.
    result: b.result === "rate_limited" ? "error" : b.result,
    ...(b.result === "rate_limited" ? { error: "rate_limited" } : {}),
  };
  const fresh = llm.tracker.record(r);
  return Response.json({ ok: true, id: r.id, duplicate: !fresh }, { status: fresh ? 201 : 200 });
}

/**
 * GET /v1/usage (PET-1194). This month's hosted spend against the cap, for a caller that decides what to do with
 * the remainder. Same bearer as /v1/ask. It returns totals only: no calls, no callers, no text. A running
 * batch's reservation counts as spent.
 */
export function handleUsage(req: Request, llm: Llm): Response {
  const id = authenticate(req, llm);
  if (!id) return Response.json({ error: "unauthorized" }, { status: 401 });
  noteShared(llm, id, "/v1/usage");
  const now = new Date();
  const spent = llm.tracker.monthSpend(HOSTED, now);
  return Response.json({ month: now.toISOString().slice(0, 7), capUsd: llm.capUsd, hostedSpendUsd: spent, remainingUsd: Math.max(0, llm.capUsd - spent) });
}
