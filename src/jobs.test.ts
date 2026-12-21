import { describe, expect, test } from "bun:test";
import { Gateway, Tracker } from "./llm";
import type { ProviderSetup } from "./llm";
import { applyJob, JOB_CLASSES } from "./jobs";
import { ollamaProvider } from "./llm/providers";
import { handleAsk, handleChat, type Llm } from "./routes";

const setup = (call: ProviderSetup["call"], over: Partial<ProviderSetup> = {}): ProviderSetup => ({ model: "m", call, concurrency: 1, usdPerMTokIn: 0, usdPerMTokOut: 0, timeoutMs: 1000, ...over });
const mk = (call: ProviderSetup["call"], over: Partial<ProviderSetup> = {}) => {
  const tracker = new Tracker({ line: () => {} });
  return { g: new Gateway({ providers: { ollama: setup(call, over) }, tracker, hostedMonthlyCapUsd: 100 }), tracker };
};
const hang: ProviderSetup["call"] = (_r, signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));

describe("applyJob", () => {
  test("fills what the request left unset, and the request's own fields win", () => {
    const r = applyJob({ caller: "t", provider: "ollama", prompt: "p", job: "cortex/fast", maxTokens: 50 });
    expect("req" in r && r.req).toMatchObject({ priority: 0, maxTokens: 50, numCtx: 4096, idempotent: true });
  });
  test("a chat request gets the class window in chat.numCtx", () => {
    const r = applyJob({ caller: "t", provider: "ollama", prompt: "", job: "cortex/tools", chat: { messages: [{}] } });
    expect("req" in r && r.req.chat?.numCtx).toBe(JOB_CLASSES["cortex/tools"]!.numCtx);
  });
  test("an unknown class is an error", () => expect(applyJob({ caller: "t", provider: "ollama", prompt: "p", job: "nope" })).toEqual({ error: "unknown job class nope" }));
  test("no class leaves the request alone", () => {
    const req = { caller: "t", provider: "ollama" as const, prompt: "p" };
    expect(applyJob(req)).toEqual({ req });
  });
});

describe("idempotent retry", () => {
  test("an idempotent timeout runs once more and both attempts are audited", async () => {
    let n = 0;
    const { g, tracker } = mk((_r, s) => (++n === 1 ? hang(_r, s) : Promise.resolve({ text: "ok", tokensIn: 1, tokensOut: 1 })), { timeoutMs: 20 });
    const r = await g.ask({ caller: "t", provider: "ollama", prompt: "p", requestId: "a", idempotent: true });
    expect(r.ok).toBe(true);
    expect(n).toBe(2);
    expect(tracker.calls().map((c) => [c.result, c.retry ?? false])).toEqual([["ok", true], ["timeout", false]]);
  });
  test("a timeout without the flag propagates and runs once", async () => {
    let n = 0;
    const { g } = mk((r, s) => (n++, hang(r, s)), { timeoutMs: 20 });
    expect((await g.ask({ caller: "t", provider: "ollama", prompt: "p" })).record.result).toBe("timeout");
    expect(n).toBe(1);
  });
  test("a class that is idempotent retries, and a retry that times out too stops there", async () => {
    let n = 0;
    const { g } = mk((r, s) => (n++, hang(r, s)), { timeoutMs: 20 });
    const r = await g.ask({ caller: "t", provider: "ollama", prompt: "p", job: "cortex/fast" });
    expect(r.record.result).toBe("timeout");
    expect(n).toBe(2);
  });
  test("an error is not retried", async () => {
    let n = 0;
    const { g } = mk(async () => { n++; throw new Error("boom"); });
    await g.ask({ caller: "t", provider: "ollama", prompt: "p", idempotent: true });
    expect(n).toBe(1);
  });
  test("the record names the job class", async () => {
    const { g } = mk(async () => ({ text: "x", tokensIn: 1, tokensOut: 1 }));
    expect((await g.ask({ caller: "t", provider: "ollama", prompt: "p", job: "cortex/think" })).record.job).toBe("cortex/think");
  });
});

describe("json_schema passthrough", () => {
  const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
  test("a plain ask sends the schema as Ollama's format", async () => {
    let body: Record<string, unknown> = {};
    const f = (async (_u: unknown, init: RequestInit) => { body = JSON.parse(String(init.body)); return Response.json({ message: { content: "{}" } }); }) as unknown as typeof fetch;
    await ollamaProvider("http://x", "m", f)({ caller: "t", provider: "ollama", prompt: "p", jsonSchema: schema }, new AbortController().signal);
    expect(body.format).toEqual(schema);
  });
  test("a chat format object passes through", async () => {
    let body: Record<string, unknown> = {};
    const f = (async (_u: unknown, init: RequestInit) => { body = JSON.parse(String(init.body)); return Response.json({ message: { content: "{}" } }); }) as unknown as typeof fetch;
    await ollamaProvider("http://x", "m", f)({ caller: "t", provider: "ollama", prompt: "", chat: { messages: [{ role: "user", content: "x" }], format: schema } }, new AbortController().signal);
    expect(body.format).toEqual(schema);
  });
  test("a hosted lane refuses a schema", async () => {
    const tracker = new Tracker({ line: () => {} });
    const g = new Gateway({ providers: { haiku: setup(async () => ({ text: "x", tokensIn: 0, tokensOut: 0 })) }, tracker, hostedMonthlyCapUsd: 1 });
    const r = await g.ask({ caller: "t", provider: "haiku", prompt: "p", jsonSchema: schema });
    expect(r.record.error).toBe("jsonSchema applies to ollama only");
  });
});

describe("routes", () => {
  const { g, tracker } = mk(async () => ({ text: "hi", tokensIn: 1, tokensOut: 1 }));
  const llm: Llm = { gateway: g, tracker, askToken: "tok", capUsd: 1 };
  const post = (fn: typeof handleAsk, body: unknown) => fn(new Request("http://x", { method: "POST", headers: { authorization: "Bearer tok" }, body: JSON.stringify(body) }), llm);
  test("ask takes job, idempotent and jsonSchema", async () => {
    const r = await post(handleAsk, { caller: "t", provider: "ollama", prompt: "p", job: "cortex/fast", idempotent: true, jsonSchema: { type: "object" } });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { record: { job: string } }).record.job).toBe("cortex/fast");
  });
  test("ask refuses a bad job name, a non-boolean flag and an array schema", async () => {
    for (const extra of [{ job: "Bad Name" }, { idempotent: "yes" }, { jsonSchema: [] }]) {
      expect((await post(handleAsk, { caller: "t", provider: "ollama", prompt: "p", ...extra })).status).toBe(400);
    }
  });
  test("an unknown class is a 502 with the reason on the record", async () => {
    const r = await post(handleAsk, { caller: "t", provider: "ollama", prompt: "p", job: "cortex/nope" });
    expect(r.status).toBe(502);
  });
  test("chat takes a schema object as format, and refuses other types", async () => {
    const msg = [{ role: "user", content: "x" }];
    expect((await post(handleChat, { caller: "t", messages: msg, format: { type: "object" }, job: "cortex/tools" })).status).toBe(200);
    expect((await post(handleChat, { caller: "t", messages: msg, format: "xml" })).status).toBe(400);
  });
});
