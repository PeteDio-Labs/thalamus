import { cortexSlots } from "./cortex";
import { describe, expect, test } from "bun:test";
import { ConfigError } from "../config";
import { Gateway, Tracker } from "../llm";
import { createApp } from "../app";
import { PriorityQueue } from "../llm/queue";
import { Cortex, needFor, neverSent, parseLanes, RENDER_IDLE_MS, LEND_IDLE_MS, RENDER_LOST_MS, parseRender, type LaneConfig } from "./cortex";
import { cortexProvider } from "./provider";
import { parseCoderTokens } from "./openai";

const LANES: LaneConfig[] = [
  { id: "laptop", url: "http://laptop:11434", role: "boost", models: { short: "qwen3-gpu:14b", long: "qwen3:8b", coder: "coder:14b" } },
  { id: "floor", url: "http://floor:11434", role: "floor", models: { short: "qwen3:8b" } },
];
const JSON_LANES = JSON.stringify(LANES);

function pool(over: { idleMs?: number; fetchImpl?: typeof fetch } = {}) {
  let t = 1_000_000;
  const cx = new Cortex(LANES, { idleMs: 60_000, now: () => t, ...over });
  return { cx, advance: (ms: number) => (t += ms) };
}

describe("parseLanes fails closed", () => {
  test("a good list parses", () => expect(parseLanes(JSON_LANES).map((l) => l.id)).toEqual(["laptop", "floor"]));
  test("bad JSON, an empty list, a duplicate id and a bad url all throw ConfigError", () => {
    expect(() => parseLanes("nope")).toThrow(ConfigError);
    expect(() => parseLanes("[]")).toThrow(ConfigError);
    expect(() => parseLanes(JSON.stringify([LANES[1], LANES[1]]))).toThrow(ConfigError);
    expect(() => parseLanes(JSON.stringify([{ ...LANES[1], url: "floor:11434" }]))).toThrow(ConfigError);
  });
  test("a pool with no floor lane throws, because coding mode would leave Reflex nowhere to go", () => {
    expect(() => parseLanes(JSON.stringify([LANES[0]]))).toThrow(ConfigError);
  });
  test("a lane with no usable model throws", () => {
    expect(() => parseLanes(JSON.stringify([LANES[1], { id: "x", url: "http://x:1", role: "boost", models: {} }]))).toThrow(ConfigError);
  });
});

describe("plan", () => {
  test("normal mode puts the boost lane first, then the floor", () => {
    const { cx } = pool();
    expect(cx.plan("short").map((c) => `${c.lane.id}:${c.model}`)).toEqual(["laptop:qwen3-gpu:14b", "floor:qwen3:8b"]);
    expect(cx.plan("long").map((c) => `${c.lane.id}:${c.model}`)).toEqual(["laptop:qwen3:8b", "floor:qwen3:8b"]);
  });
  test("a coder request goes only to a lane that holds a coder", () => {
    expect(pool().cx.plan("coder").map((c) => c.lane.id)).toEqual(["laptop"]);
  });
  test("a down lane sorts after the lanes that are up", () => {
    const { cx } = pool();
    cx.health.set("laptop", { up: false, at: 1 });
    expect(cx.plan("short").map((c) => c.lane.id)).toEqual(["floor", "laptop"]);
  });
  test("coding mode sends everything else to the floor lane only", () => {
    const { cx } = pool();
    cx.begin();
    expect(cx.mode()).toBe("coding");
    expect(cx.plan("short").map((c) => c.lane.id)).toEqual(["floor"]);
    expect(cx.plan("long").map((c) => c.lane.id)).toEqual(["floor"]);
    expect(cx.plan("coder").map((c) => c.lane.id)).toEqual(["laptop"]);
  });
});

describe("the coding lease", () => {
  test("stays open while a request runs, then for the idle window, then ends", () => {
    const { cx, advance } = pool();
    const end = cx.begin();
    advance(10 * 60_000);
    expect(cx.mode()).toBe("coding");
    end();
    advance(59_000);
    expect(cx.mode()).toBe("coding");
    advance(2_000);
    expect(cx.mode()).toBe("normal");
  });
  test("ending a request twice does not drive the count below zero", () => {
    const { cx } = pool();
    const end = cx.begin();
    end();
    end();
    expect(cx.coderInflight).toBe(0);
  });
  test("an override beats the lease, and auto hands the pool back", () => {
    const { cx, advance } = pool();
    cx.setOverride("coding", 5);
    expect(cx.mode()).toBe("coding");
    advance(6 * 60_000);
    expect(cx.mode()).toBe("normal");
    cx.begin();
    cx.setOverride("normal", 5);
    expect(cx.mode()).toBe("normal");
    cx.setOverride("auto");
    expect(cx.mode()).toBe("coding");
  });
  test("when coding ends, tick unloads the coder from the boost lane", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${url} ${init?.body ?? ""}`);
      return new Response("{}");
    }) as unknown as typeof fetch;
    const { cx, advance } = pool({ fetchImpl });
    const end = cx.begin();
    await cx.tick();
    end();
    advance(61_000);
    await cx.tick();
    expect(calls).toEqual([`http://laptop:11434/api/generate {"model":"coder:14b","keep_alive":0}`]);
    await cx.tick();
    expect(calls.length).toBe(1);
  });
  test("an unload that fails is retried on the next tick", async () => {
    let up = false;
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (!up) throw new Error("down");
      return new Response("{}");
    }) as unknown as typeof fetch;
    const { cx, advance } = pool({ fetchImpl });
    const end = cx.begin();
    await cx.tick();
    end();
    advance(61_000);
    await cx.tick();
    up = true;
    await cx.tick();
    await cx.tick();
    expect(calls.length).toBe(2);
  });
  test("a forced normal mode does not unload a coder that is serving a request", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => (calls.push(url), new Response("{}"))) as unknown as typeof fetch;
    const { cx } = pool({ fetchImpl });
    const end = cx.begin();
    await cx.tick();
    cx.setOverride("normal", 5);
    await cx.tick();
    expect(calls).toEqual([]);
    end();
    await cx.tick();
    expect(calls.length).toBe(1);
  });
  test("probe marks a lane down on a refused connection and up on an answer", async () => {
    const fetchImpl = (async (url: string) => {
      if (url.startsWith("http://laptop")) throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
      return new Response("{}");
    }) as unknown as typeof fetch;
    const { cx } = pool({ fetchImpl });
    await cx.probe();
    expect(cx.health.get("laptop")?.up).toBe(false);
    expect(cx.health.get("floor")?.up).toBe(true);
  });
});

describe("neverSent and needFor", () => {
  test("a refused or unreachable host never sent; a timeout or reset might have", () => {
    expect(neverSent(Object.assign(new Error("x"), { code: "ConnectionRefused" }))).toBe(true);
    expect(neverSent(new Error("connect EHOSTUNREACH 1.2.3.4"))).toBe(true);
    expect(neverSent(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe(false);
    expect(neverSent(new Error("socket hang up ECONNRESET"))).toBe(false);
  });
  test("a long prompt or a numCtx over 8K needs the long lane", () => {
    expect(needFor(1000)).toBe("short");
    expect(needFor(30_000)).toBe("long");
    expect(needFor(10, 16384)).toBe("long");
  });
});

describe("cortexProvider", () => {
  const req = { caller: "kuma-triage", provider: "ollama" as const, prompt: "hi" };
  const ok = () => new Response(JSON.stringify({ message: { content: "ok" }, prompt_eval_count: 3, eval_count: 2 }));
  test("uses the boost lane in normal mode and names the lane and model that answered", async () => {
    const urls: string[] = [];
    const f = (async (u: string) => (urls.push(u), ok())) as unknown as typeof fetch;
    const r = await cortexProvider(pool().cx, f)(req, new AbortController().signal);
    expect(urls).toEqual(["http://laptop:11434/api/chat"]);
    expect([r.lane, r.model]).toEqual(["laptop", "qwen3-gpu:14b"]);
  });
  test("falls to the floor lane when the boost lane refuses the connection", async () => {
    const f = (async (u: string) => {
      if (u.includes("laptop")) throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
      return ok();
    }) as unknown as typeof fetch;
    const r = await cortexProvider(pool().cx, f)(req, new AbortController().signal);
    expect(r.lane).toBe("floor");
  });
  test("a timeout on the boost lane propagates and does not run the request on the floor", async () => {
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(u);
      throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    await expect(cortexProvider(pool().cx, f)(req, new AbortController().signal)).rejects.toThrow("aborted");
    expect(urls.length).toBe(1);
  });
  test("in coding mode a Reflex request goes to the floor lane", async () => {
    const { cx } = pool();
    cx.begin();
    const urls: string[] = [];
    const f = (async (u: string) => (urls.push(u), ok())) as unknown as typeof fetch;
    await cortexProvider(cx, f)(req, new AbortController().signal);
    expect(urls).toEqual(["http://floor:11434/api/chat"]);
  });
  test("a long prompt asks for a 32K context on the lane that answers", async () => {
    let body = "";
    const f = (async (_u: string, init?: RequestInit) => ((body = String(init?.body)), ok())) as unknown as typeof fetch;
    await cortexProvider(pool().cx, f)({ ...req, prompt: "x".repeat(30_000) }, new AbortController().signal);
    expect(JSON.parse(body).options.num_ctx).toBe(32768);
    expect(JSON.parse(body).model).toBe("qwen3:8b");
  });
});

describe("the coding door", () => {
  const TOKEN = "t".repeat(24) + "qc";
  const { auth } = parseCoderTokens(`qwen-code=${TOKEN}`);
  const verifier = { verify: async () => ({}) } as never;
  function app(fetchImpl: typeof fetch, timeouts: { coderIdleMs?: number; coderTotalMs?: number } = {}, coderAuth = auth) {
    const { cx } = pool();
    const tracker = new Tracker({ line: () => {} });
    const llm = { gateway: new Gateway({ providers: {}, tracker, hostedMonthlyCapUsd: 1 }), tracker, askToken: "ask-token-ask-token-ask-token", capUsd: 1, cortex: cx, coderAuth };
    return { cx, tracker, handle: createApp({ verifier, llm, fetchImpl, ...timeouts }) };
  }
  const post = (a: ReturnType<typeof app>, body: unknown, token: string | null = TOKEN) =>
    a.handle(new Request("http://x/v1/chat/completions", { method: "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }));

  test("refuses a missing, wrong or malformed token", async () => {
    const a = app((async () => new Response("{}")) as unknown as typeof fetch);
    expect((await post(a, { messages: [{ role: "user", content: "hi" }] }, null)).status).toBe(401);
    expect((await post(a, { messages: [{ role: "user", content: "hi" }] }, "wrong")).status).toBe(401);
    expect(parseCoderTokens("a=short").skipped).toBe(1);
    expect(parseCoderTokens(`a=${TOKEN},b=${TOKEN}`).skipped).toBe(1);
    expect(parseCoderTokens(undefined).auth.tokens.size).toBe(0);
  });
  test("forwards to the coder lane with the lane's model, opens the lease, and audits the call", async () => {
    let sent: Record<string, unknown> = {};
    let url = "";
    const f = (async (u: string, init?: RequestInit) => {
      url = u;
      sent = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ message: { content: "done" } }], usage: { prompt_tokens: 40, completion_tokens: 7 } });
    }) as unknown as typeof fetch;
    const a = app(f);
    const res = await post(a, { model: "gpt-4", messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(200);
    expect(url).toBe("http://laptop:11434/v1/chat/completions");
    expect(sent.model).toBe("coder:14b");
    expect(a.cx.mode()).toBe("coding");
    const [rec] = a.tracker.calls(1);
    expect([rec.caller, rec.result, rec.lane, rec.model, rec.tokensIn, rec.tokensOut]).toEqual(["qwen-code", "ok", "laptop", "coder:14b", 40, 7]);
    expect(JSON.stringify(rec)).not.toContain("hi");
  });
  test("streams the lane's bytes through unchanged and audits the final usage chunk", async () => {
    const sse = `data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":5}}\n\ndata: [DONE]\n\n`;
    let sent: Record<string, unknown> = {};
    const f = (async (_u: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const a = app(f);
    const res = await post(a, { stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(await res.text()).toBe(sse);
    expect((sent.stream_options as { include_usage: boolean }).include_usage).toBe(true);
    const [rec] = a.tracker.calls(1);
    expect([rec.result, rec.tokensIn, rec.tokensOut, rec.responseChars]).toEqual(["ok", 11, 5, sse.length]);
    expect(a.cx.coderInflight).toBe(0);
  });
  test("a down coder lane is a 503 that names the reason, and the lease does not open", async () => {
    const a = app((async () => new Response("{}")) as unknown as typeof fetch);
    a.cx.health.set("laptop", { up: false, at: 1 });
    const res = await post(a, { messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(503);
    expect(a.cx.mode()).toBe("normal");
    expect(a.tracker.calls(1)[0].result).toBe("error");
  });
  test("a refused connection is a 502, and the lease still ends", async () => {
    const f = (async () => {
      throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
    }) as unknown as typeof fetch;
    const a = app(f);
    expect((await post(a, { messages: [{ role: "user", content: "hi" }] })).status).toBe(502);
    expect(a.cx.coderInflight).toBe(0);
  });
  test("a third request in flight is a 429", async () => {
    const a = app((async () => new Response("{}")) as unknown as typeof fetch);
    a.cx.begin();
    a.cx.begin();
    expect((await post(a, { messages: [{ role: "user", content: "hi" }] })).status).toBe(429);
  });
  test("with no tokens configured, a request that looks valid is refused", async () => {
    const a = app((async () => new Response("{}")) as unknown as typeof fetch, {}, parseCoderTokens(undefined).auth);
    expect((await post(a, { messages: [{ role: "user", content: "hi" }] })).status).toBe(401);
    expect(a.cx.coderInflight).toBe(0);
  });
  test("a lane that never answers is cut off, and the lease slot is freed", async () => {
    const f = ((_u: string, init?: RequestInit) =>
      new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal?.reason)))) as unknown as typeof fetch;
    const a = app(f, { coderIdleMs: 30 });
    const res = await post(a, { messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(502);
    expect(a.cx.coderInflight).toBe(0);
    expect(a.tracker.calls(1)[0].error).toContain("no data from the lane");
  });
  test("a stream that stalls mid-way is cut off, audited as the lane's failure, and frees the slot", async () => {
    const f = (async (_u: string, init?: RequestInit) => {
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
          init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const a = app(f, { coderIdleMs: 40 });
    const res = await post(a, { stream: true, messages: [{ role: "user", content: "hi" }] });
    await res.text().catch(() => "");
    expect(a.cx.coderInflight).toBe(0);
    const rec = a.tracker.calls(1)[0];
    expect(rec.result).toBe("error");
    expect(rec.error).toContain("lane");
  });
  test("a client that hangs up mid-stream frees the slot and is audited as a hang-up", async () => {
    const f = (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: x\n\n")); } }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const a = app(f);
    const ctl = new AbortController();
    const res = await a.handle(new Request("http://x/v1/chat/completions", { method: "POST", signal: ctl.signal, headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }] }) }));
    const reader = res.body!.getReader();
    await reader.read();
    ctl.abort();
    await reader.cancel().catch(() => undefined);
    await Bun.sleep(20);
    expect(a.cx.coderInflight).toBe(0);
    expect(a.tracker.calls(1)[0].error).toContain("client closed");
  });
  test("a reply cut off in a non-stream call is a 502 and not a success", async () => {
    const f = (async () => new Response(new ReadableStream({ start(c) { c.error(new Error("reset")); } }))) as unknown as typeof fetch;
    const a = app(f);
    const res = await post(a, { messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(502);
    expect(a.tracker.calls(1)[0].result).toBe("error");
    expect(a.cx.coderInflight).toBe(0);
  });
  test("a stream longer than the total limit is not cut, because only the idle timer watches a stream", async () => {
    const f = (async () => {
      const body = new ReadableStream({
        async start(c) {
          for (let i = 0; i < 4; i++) {
            c.enqueue(new TextEncoder().encode(`data: {"choices":[]}\n\n`));
            await Bun.sleep(25);
          }
          c.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const a = app(f, { coderIdleMs: 200, coderTotalMs: 50 });
    const res = await post(a, { stream: true, messages: [{ role: "user", content: "hi" }] });
    expect((await res.text()).split("data:").length - 1).toBe(4);
    expect(a.tracker.calls(1)[0].result).toBe("ok");
  });
  test("a slow reply that is not streamed is allowed past the idle limit", async () => {
    const f = (async () => {
      await Bun.sleep(60);
      return Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
    }) as unknown as typeof fetch;
    const a = app(f, { coderIdleMs: 200, coderTotalMs: 2000 });
    expect((await post(a, { messages: [{ role: "user", content: "hi" }] })).status).toBe(200);
  });
  test("a non-streamed reply that outlasts the total limit is a 502", async () => {
    const f = ((_u: string, init?: RequestInit) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal?.reason)))) as unknown as typeof fetch;
    const a = app(f, { coderIdleMs: 5000, coderTotalMs: 40 });
    expect((await post(a, { messages: [{ role: "user", content: "hi" }] })).status).toBe(502);
    expect(a.cx.coderInflight).toBe(0);
  });
  test("a bearer with a multibyte character is a 401, not a 500", async () => {
    const a = app((async () => new Response("{}")) as unknown as typeof fetch);
    expect((await post(a, { messages: [{ role: "user", content: "hi" }] }, "é".repeat(TOKEN.length))).status).toBe(401);
  });
  test("rejects a body with no messages", async () => {
    const a = app((async () => new Response("{}")) as unknown as typeof fetch);
    expect((await post(a, { messages: [] })).status).toBe(400);
  });
});

describe("/v1/mode", () => {
  const verifier = { verify: async () => ({}) } as never;
  function setup() {
    const { cx } = pool();
    const tracker = new Tracker({ line: () => {} });
    const llm = { gateway: new Gateway({ providers: {}, tracker, hostedMonthlyCapUsd: 1 }), tracker, askToken: "ask-token-ask-token-ask-token", capUsd: 1, cortex: cx };
    const post = (body: unknown, token = llm.askToken) => createApp({ verifier, llm })(new Request("http://x/v1/mode", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { cx, post };
  }
  test("forces coding mode and hands it back", async () => {
    const { cx, post } = setup();
    expect((await post({ mode: "coding", minutes: 30 })).status).toBe(200);
    expect(cx.mode()).toBe("coding");
    await post({ mode: "auto" });
    expect(cx.mode()).toBe("normal");
  });
  test("refuses a wrong token, an unknown mode, an unknown field and a bad length", async () => {
    const { post } = setup();
    expect((await post({ mode: "coding" }, "nope")).status).toBe(401);
    expect((await post({ mode: "gaming" })).status).toBe(400);
    expect((await post({ mode: "coding", x: 1 })).status).toBe(400);
    expect((await post({ mode: "coding", minutes: 9999 })).status).toBe(400);
  });
});

describe("GET /v1/cortex", () => {
  const verifier = { verify: async () => ({}) } as never;
  function get(token: string) {
    const { cx } = pool();
    const tracker = new Tracker({ line: () => {} });
    const llm = { gateway: new Gateway({ providers: {}, tracker, hostedMonthlyCapUsd: 1 }), tracker, askToken: "ask-token-ask-token-ask-token", capUsd: 1, cortex: cx };
    return createApp({ verifier, llm })(new Request("http://x/v1/cortex", { headers: { authorization: `Bearer ${token}` } }));
  }
  test("returns the pool status to a bearer caller", async () => {
    const r = await get("ask-token-ask-token-ask-token");
    expect(r.status).toBe(200);
    const b = (await r.json()) as { mode: string; lanes: unknown[] };
    expect(b.mode).toBe("normal");
    expect(b.lanes.length).toBeGreaterThan(0);
  });
  test("refuses a wrong bearer", async () => {
    expect((await get("nope")).status).toBe(401);
  });
});

describe("an image on the boost card (PET-1209)", () => {
  test("sends other work to the floor lane, unloads the boost models, and hands the lane back", async () => {
    const calls: string[] = [];
    const cortex = new Cortex(
      [
        { id: "laptop", url: "http://l:1", role: "boost", models: { short: "m14" } },
        { id: "3060ti", url: "http://g:1", role: "floor", models: { short: "m8" } },
      ],
      {
        fetchImpl: (async (url: string, init?: RequestInit) => {
          calls.push(`${url} ${init?.body ?? ""}`);
          const loaded = calls.some((c) => c.includes("/api/generate")) ? [] : [{ name: "m14" }];
          return Response.json(url.endsWith("/api/ps") ? { models: loaded } : {});
        }) as unknown as typeof fetch,
      },
    );
    const lanes = () => cortex.plan("short").map((c) => c.lane.id);
    expect(lanes()).toEqual(["laptop", "3060ti"]);
    const release = await cortex.beginImage(1000, 1);
    expect(cortex.imagingOn("laptop")).toBe(true);
    expect(cortex.imagingOn("3060ti")).toBe(false);
    expect(lanes()).toEqual(["3060ti"]);
    expect(calls).toEqual(["http://l:1/api/ps ", 'http://l:1/api/generate {"model":"m14","keep_alive":0}', "http://l:1/api/ps "]);
    release();

    expect(cortex.imagingOn("laptop")).toBe(false);
    release();
    expect(lanes()).toEqual(["laptop", "3060ti"]);
  });

  test("goes ahead when the boost lane does not answer", async () => {
    const cortex = new Cortex([{ id: "laptop", url: "http://l:1", role: "boost", models: { short: "m14" } }], {
      fetchImpl: (async () => {
        throw new Error("ConnectionRefused");
      }) as unknown as typeof fetch,
    });
    (await cortex.beginImage())();
    expect(cortex.plan("short")).toHaveLength(1);
  });
});

describe("a last-resort lane", () => {
  const withLast = [...LANES, { id: "spare", url: "http://spare:11434", role: "last", models: { short: "qwen3:4b" } }];
  const ids = (c: Cortex) => c.plan("short").map((p) => p.lane.id);
  test("comes after the floor in both modes", () => {
    const c = new Cortex(parseLanes(JSON.stringify(withLast)));
    expect(ids(c)).toEqual(["laptop", "floor", "spare"]);
    c.setOverride("coding");
    expect(ids(c)).toEqual(["floor", "spare"]);
    expect(c.plan("long").map((p) => p.lane.id)).toEqual(["floor", "spare"]);
  });
  test("a down floor lane goes behind it", () => {
    const c = new Cortex(parseLanes(JSON.stringify(withLast)));
    c.health.set("floor", { up: false, at: 1 });
    expect(ids(c)).toEqual(["laptop", "spare", "floor"]);
  });
  test("an idle last lane never jumps a busy floor lane", async () => {
    const c = new Cortex(parseLanes(JSON.stringify(withLast)));
    c.setOverride("coding");
    const calls: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const run = cortexProvider(c, (async (url: string) => {
      calls.push(new URL(url).hostname);
      await gate;
      return new Response(JSON.stringify({ response: "ok", message: { content: "ok" }, done: true }));
    }) as unknown as typeof fetch);
    const signal = new AbortController().signal;
    const both = [run({ prompt: "a" } as never, signal), run({ prompt: "b" } as never, signal)];
    release();
    await Promise.all(both);
    expect(calls).toEqual(["floor", "floor"]);
  });
});

test("a last lane adds no queue slot", () => {
  const lanes = [...LANES, { id: "spare", url: "http://spare:11434", role: "last", models: { short: "qwen3:4b" } }];
  expect(cortexSlots(parseLanes(JSON.stringify(lanes)))).toBe(2);
});

describe("render holds", () => {
  const three: LaneConfig[] = [...LANES, { id: "small", url: "http://small:11434", role: "floor", models: { short: "qwen3:4b" } }];
  const render = { statusUrl: "http://render/holds", lanes: ["laptop", "small"] };

  function rig(holds: unknown = ["laptop", "small", "floor"]) {
    let t = 1_000_000;
    let answer: unknown = holds;
    const unloaded: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === render.statusUrl) {
        if (answer === null) throw new Error("ECONNREFUSED");
        return Response.json({ holds: answer });
      }
      if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "qwen3:4b" }, { name: "qwen3-gpu:14b" }, { name: "qwen3-embedding:0.6b" }] });
      unloaded.push(`${new URL(url).hostname}:${(JSON.parse(String(init?.body)) as { model: string }).model}`);
      return new Response("{}");
    }) as unknown as typeof fetch;
    const cx = new Cortex(three, { now: () => t, fetchImpl, render });
    return { cx, unloaded, advance: (ms: number) => (t += ms), answer: (a: unknown) => (answer = a) };
  }

  test("held lanes leave short and long requests, a lane outside LLM_RENDER_LANES cannot be held, and the embedder stays", async () => {
    const { cx, unloaded } = rig();
    await cx.readHolds();
    expect(cx.status().renderHolds).toEqual(["laptop", "small"]);
    expect(cx.plan("short").map((c) => c.lane.id)).toEqual(["floor", "laptop", "small"]);
    expect(cx.plan("long").map((c) => c.lane.id)).toEqual(["floor", "laptop", "small"]);
    expect(cx.plan("coder").map((c) => c.lane.id)).toEqual(["laptop"]);
    expect(cx.slots()).toBe(1);
    expect(cx.boostRendering()).toBe(true);
    expect(unloaded.sort()).toEqual(["laptop:qwen3-gpu:14b", "small:qwen3:4b"]);
  });

  test("when the free lane is down, the held lanes serve and keep their models", async () => {
    const { cx, unloaded } = rig();
    cx.health.set("floor", { up: false, at: 1 });
    await cx.readHolds();
    expect(unloaded).toEqual([]);
    expect(cx.plan("short").map((c) => c.lane.id)).toEqual(["laptop", "small", "floor"]);
  });

  test("an away lane is emptied once, then left alone, even when coding ends", async () => {
    const unloaded: string[] = [];
    let answer: unknown = { holds: [], away: ["laptop", "floor"] };
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === render.statusUrl) return Response.json(answer);
      if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "qwen3-gpu:14b" }, { name: "qwen3:4b" }] });
      unloaded.push(`${new URL(url).hostname}:${(JSON.parse(String(init?.body)) as { model: string }).model}`);
      return new Response("{}");
    }) as unknown as typeof fetch;
    const cx = new Cortex(three, { now: () => 1, fetchImpl, render });
    await cx.readHolds();
    expect(cx.status().away).toEqual(["laptop"]);
    expect(cx.plan("short").map((c) => c.lane.id)).toEqual(["floor", "small", "laptop"]);
    expect(unloaded).toEqual(["laptop:qwen3-gpu:14b"]);
    unloaded.length = 0;
    answer = { holds: ["small"], away: ["laptop"] };
    await cx.readHolds();
    expect(unloaded).toEqual(["small:qwen3:4b"]);
    unloaded.length = 0;
    cx.setOverride("coding");
    await cx.tick();
    cx.setOverride("auto");
    await cx.tick();
    expect(unloaded.filter((u) => u.startsWith("laptop:"))).toEqual([]);
    answer = { holds: [] };
    await cx.readHolds();
    expect(cx.status().away).toEqual([]);
    expect(cx.plan("short")[0]!.lane.id).toBe("laptop");
  });

  test("an away lane that could not be emptied is tried again until it is", async () => {
    let status = 500;
    let posts = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === render.statusUrl) return Response.json({ holds: [], away: ["laptop"] });
      if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "qwen3-gpu:14b" }] });
      posts++;
      return new Response("{}", { status });
    }) as unknown as typeof fetch;
    const cx = new Cortex(three, { now: () => 1, fetchImpl, render });
    cx.health.set("floor", { up: false, at: 1 });
    cx.health.set("small", { up: false, at: 1 });
    await cx.readHolds();
    expect(posts).toBe(0); // no free card: skipped, not done
    cx.health.set("floor", { up: true, at: 2 });
    await cx.readHolds();
    status = 200;
    await cx.readHolds();
    await cx.readHolds();
    expect(posts).toBe(2); // one refused, one that worked, then left alone
  });

  test("an away lane is emptied again after the relay was quiet long enough to give it back", async () => {
    let t = 1;
    let down = false;
    let posts = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === render.statusUrl) {
        if (down) throw new Error("ECONNREFUSED");
        return Response.json({ holds: [], away: ["laptop"] });
      }
      if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "qwen3-gpu:14b" }] });
      posts++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const cx = new Cortex(three, { now: () => t, fetchImpl, render });
    await cx.readHolds();
    down = true;
    t += 61_000;
    await cx.readHolds();
    expect(cx.held().size).toBe(0);
    down = false;
    await cx.readHolds();
    await cx.readHolds();
    expect(posts).toBe(2);
  });

  test("an away lane that served a failover chat call is emptied again when a card is free", async () => {
    let unloads = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === render.statusUrl) return Response.json({ holds: [], away: ["laptop"] });
      if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "qwen3-gpu:14b" }] });
      unloads++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const cx = new Cortex(three, { now: () => 1, fetchImpl, render });
    await cx.readHolds();
    for (const id of ["floor", "small"]) cx.health.set(id, { up: false, at: 1 });
    const chat = (async (input: string | URL | Request) => {
      if (!String(input).startsWith("http://laptop")) throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
      return Response.json({ response: "ok", done: true });
    }) as unknown as typeof fetch;
    const r = await cortexProvider(cx, chat)({ prompt: "hi" } as never, new AbortController().signal);
    expect((r as { lane?: string }).lane).toBe("laptop");
    await cx.readHolds();
    expect(unloads).toBe(1); // still no free card
    cx.health.set("floor", { up: true, at: 2 });
    await cx.readHolds();
    await cx.readHolds();
    expect(unloads).toBe(2);
  });

  test("an empty answer releases at once, and a renderer that vanishes releases after 60 s", async () => {
    const r = rig();
    await r.cx.readHolds();
    r.answer([]);
    await r.cx.readHolds();
    expect(r.cx.held().size).toBe(0);
    r.answer(["small"]);
    await r.cx.readHolds();
    r.answer(null);
    await r.cx.readHolds();
    expect(r.cx.rendering("small")).toBe(true);
    r.advance(60_001);
    expect(r.cx.rendering("small")).toBe(false);
  });

  test("in coding mode a free boost lane is not a free card, so the held floor keeps its model", async () => {
    const { cx, unloaded } = rig(["small"]);
    cx.health.set("floor", { up: false, at: 1 });
    cx.begin();
    await cx.readHolds();
    expect(unloaded).toEqual([]);
  });

  test("a forced normal mode does not unload a coder that is serving", async () => {
    const t = 1;
    const unloaded: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === render.statusUrl) return Response.json({ holds: ["laptop"] });
      if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "coder:14b" }] });
      unloaded.push(String(init?.body));
      return new Response("{}");
    }) as unknown as typeof fetch;
    const cx = new Cortex(three, { now: () => t, fetchImpl, render });
    cx.begin();
    cx.setOverride("normal");
    await cx.readHolds();
    expect(unloaded).toEqual([]);
  });

  test("a waiting call starts when the cap rises, with no other call finishing", async () => {
    let cap = 1;
    const q = new PriorityQueue(() => cap);
    let ran = false;
    let finish = () => {};
    const first = q.add(0, () => new Promise<void>((r) => (finish = r)));
    const second = q.add(0, async () => void (ran = true));
    expect(ran).toBe(false);
    cap = 2;
    q.kick();
    await second;
    expect(ran).toBe(true);
    finish();
    await first;
  });

  test("startup refuses a setting that leaves Qwen no card, names no lane, or is half set", () => {
    expect(parseRender(undefined, "", three)).toBeUndefined();
    expect(parseRender(render.statusUrl, "laptop, small", three)).toEqual(render);
    expect(() => parseRender(render.statusUrl, "laptop,small,floor", three)).toThrow(ConfigError);
    expect(() => parseRender(render.statusUrl, "nope", three)).toThrow(ConfigError);
    expect(() => parseRender(render.statusUrl, "", three)).toThrow(ConfigError);
    expect(() => parseRender(undefined, "laptop", three)).toThrow(ConfigError);
  });
});

describe('render mode', () => {
  const lanes = () => parseLanes(JSON.stringify([
    { id: 'a', url: 'http://a:1', role: 'floor', models: { short: 'm' } },
    { id: 'b', url: 'http://b:1', role: 'floor', models: { short: 'm' } },
  ]));
  const make = () => {
    let t = 1_000_000;
    let holds: string[] = [];
    let up = true;
    let progress: string | undefined;
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (!up) throw new Error('down');
      return Response.json(url.endsWith('/api/ps') ? { models: [{ name: 'm' }] } : { holds, progress });
    }) as unknown as typeof fetch;
    const cortex = new Cortex(lanes(), { fetchImpl, now: () => t, render: { statusUrl: 'http://r:8530/holds', lanes: ['b'] } });
    return { cortex, calls, tick: (ms: number) => void (t += ms), hold: (h: string[]) => void (holds = h), down: () => void (up = false), frame: (p: string) => void (progress = p) };
  };

  test('holds every card, tells the renderer, and unloads them all', async () => {
    const { cortex, calls } = make();
    expect(await cortex.renderAll(60)).toBe(true);
    expect([...cortex.held()].sort()).toEqual(['a', 'b']);
    expect(calls).toContain('POST http://r:8530/all?minutes=2');
    expect(calls).toContain('POST http://a:1/api/generate');
  });

  test('ends by itself when no card renders, when the renderer is gone, and at its limit', async () => {
    const idle = make();
    await idle.cortex.renderAll(480);
    idle.hold(['b']);
    idle.tick(RENDER_IDLE_MS);
    await idle.cortex.readHolds();
    expect(idle.cortex.renderingAll()).toBe(true);
    idle.hold([]);
    idle.tick(RENDER_IDLE_MS + 1);
    await idle.cortex.readHolds();
    expect(idle.cortex.renderingAll()).toBe(false);
    expect(idle.calls).toContain('POST http://r:8530/all?minutes=0');

    const lost = make();
    await lost.cortex.renderAll(480);
    lost.down();
    lost.tick(RENDER_LOST_MS + 1);
    await lost.cortex.readHolds();
    expect(lost.cortex.renderingAll()).toBe(true); // the last renewal may have arrived
    lost.tick(120_000);
    await lost.cortex.readHolds();
    expect(lost.cortex.renderingAll()).toBe(false);

    const limit = make();
    await limit.cortex.renderAll(1);
    limit.tick(60_001);
    await limit.cortex.readHolds();
    expect(limit.cortex.renderingAll()).toBe(false);
  });

  test('a card that checks in but finishes no frame does not keep the mode on', async () => {
    const m = make();
    await m.cortex.renderAll(480);
    m.hold(['b']);
    m.frame('job:1');
    await m.cortex.readHolds();
    m.tick(RENDER_IDLE_MS);
    m.frame('job:2');
    await m.cortex.readHolds();
    expect(m.cortex.renderingAll()).toBe(true);
    m.tick(RENDER_IDLE_MS + 1);
    await m.cortex.readHolds();
    expect(m.cortex.renderingAll()).toBe(false);
  });

  test('the limit tells the renderer before the spare card goes back', async () => {
    const m = make();
    await m.cortex.renderAll(1);
    m.tick(60_001);
    expect([...m.cortex.held()].sort()).toEqual(['a', 'b']);
    await m.cortex.readHolds();
    expect(m.calls).toContain('POST http://r:8530/all?minutes=0');
    expect([...m.cortex.held()]).toEqual([]);
  });

  test('a coder that just finished does not keep its model on a card', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/generate')) calls.push(String(init?.body));
      return Response.json(url.endsWith('/api/ps') ? { models: [{ name: 'c' }] } : { holds: [] });
    }) as unknown as typeof fetch;
    const lanes = parseLanes(JSON.stringify([{ id: 'a', url: 'http://a:1', role: 'floor', models: { short: 'm', coder: 'c' } }]));
    const cortex = new Cortex(lanes, { fetchImpl, render: { statusUrl: 'http://r:8530/holds', lanes: [] } });
    cortex.begin()();
    await cortex.renderAll(60);
    expect(calls.some((b) => b.includes('"c"'))).toBe(true);
  });

  test('local calls stay deferred until the relay gives the cards back', async () => {
    const m = make();
    await m.cortex.renderAll(60);
    m.down();
    await m.cortex.endRenderAll();
    expect(m.cortex.renderingAll()).toBe(true);
    m.tick(120_000);
    await m.cortex.readHolds();
    expect(m.cortex.renderingAll()).toBe(false);
  });

  test('a renewal already on its way cannot outlive the cancel', async () => {
    const sent: string[] = [];
    let release = () => {};
    let slow = false;
    const fetchImpl = (async (url: string) => {
      if (url.includes('/all?')) {
        if (slow && url.endsWith('=2')) await new Promise<void>((r) => (release = r));
        sent.push(url.slice(url.indexOf('minutes=')));
      }
      return Response.json({ holds: [], models: [] });
    }) as unknown as typeof fetch;
    const cortex = new Cortex(lanes(), { fetchImpl, render: { statusUrl: 'http://r:8530/holds', lanes: ['b'] } });
    await cortex.renderAll(60);
    slow = true;
    const poll = cortex.readHolds();
    await Bun.sleep(1);
    const off = cortex.endRenderAll();
    release();
    await Promise.all([poll, off]);
    expect(sent.at(-1)).toBe('minutes=0');
    expect(cortex.renderingAll()).toBe(false);
  });

  test('after a restart, local work waits until the relay has let go', async () => {
    const down = make();
    down.down();
    const stop = down.cortex.start();
    await Bun.sleep(1);
    expect(down.cortex.renderingAll()).toBe(true);
    down.tick(120_000);
    await down.cortex.readHolds();
    expect(down.cortex.renderingAll()).toBe(false);
    stop();

    const up = make();
    const stopUp = up.cortex.start();
    await Bun.sleep(1);
    expect(up.cortex.renderingAll()).toBe(false);
    expect(up.calls).toContain('POST http://r:8530/all?minutes=0');
    stopUp();
  });

  test('a cancel the relay answers with an error waits for the last renewal to lapse', async () => {
    let t = 1_000_000;
    let broken = false;
    const fetchImpl = (async (url: string) => (broken && url.includes('/all?') ? new Response('no', { status: 500 }) : Response.json({ holds: [], models: [] }))) as unknown as typeof fetch;
    const cortex = new Cortex(lanes(), { fetchImpl, now: () => t, render: { statusUrl: 'http://r:8530/holds', lanes: ['b'] } });
    await cortex.renderAll(60);
    broken = true;
    await cortex.endRenderAll();
    expect(cortex.renderingAll()).toBe(true);
    t += 120_000;
    await cortex.readHolds();
    expect(cortex.renderingAll()).toBe(false);
  });

  test('a now call borrows the spare card, keeps it for a few minutes, then gives it back', async () => {
    let t = 1_000_000;
    let holds = ['a', 'b'];
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url.includes('lend=a')) holds = ['b'];
      return Response.json(url.endsWith('/api/ps') ? { models: [{ name: 'm' }] } : { holds });
    }) as unknown as typeof fetch;
    const cortex = new Cortex(lanes(), { fetchImpl, now: () => t, lendPollMs: 1, render: { statusUrl: 'http://r:8530/holds', lanes: ['b'] } });
    expect(await cortex.lend()).toBeNull(); // nothing to lend outside render mode
    await cortex.renderAll(60);
    const card = (await cortex.lend())!;
    expect(card.lane).toBe('a');
    expect([...cortex.held()]).toEqual(['b']);
    calls.length = 0;
    await cortex.readHolds();
    expect(calls).not.toContain('http://a:1/api/ps'); // the lent card keeps its model
    expect(calls).toContain('http://r:8530/all?minutes=2&lend=a');
    card.done();
    t += LEND_IDLE_MS + 1;
    calls.length = 0;
    await cortex.readHolds();
    expect([...cortex.held()].sort()).toEqual(['a', 'b']);
    expect(calls).toContain('http://r:8530/all?minutes=2');
    expect(calls).toContain('http://a:1/api/ps');
  });
});
