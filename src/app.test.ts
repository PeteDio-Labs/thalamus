import { describe, expect, test } from "bun:test";
import { createApp, keyVersion } from "./app";
import { Gateway, Tracker } from "./llm";
import { createVerifier } from "./auth";
import { ConfigError, loadConfig } from "./config";

const TEAM = "team.example.test";
const AUD = "aud-123";

// A generated key signs the test tokens; the verifier gets its public half.
const pair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
const b64 = (b: ArrayBuffer | string) =>
  Buffer.from(typeof b === "string" ? b : new Uint8Array(b)).toString("base64url");

async function token(claims: Record<string, unknown> = {}) {
  const head = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const body = b64(
    JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], exp: Math.floor(Date.now() / 1000) + 600, email: "me@example.test", ...claims }),
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64(sig)}`;
}

const verifier = createVerifier({ teamDomain: TEAM, aud: AUD, fetchJwks: async () => ({ keys: [{ ...jwk, kid: "k1" }] }) });
const call = (app: ReturnType<typeof createApp>, path: string, jwt?: string) =>
  app(new Request(`http://x${path}`, { headers: jwt ? { "cf-access-jwt-assertion": jwt } : {} }));

describe("config fails closed", () => {
  const good = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
  test("a complete environment loads", () => expect(loadConfig(good).port).toBe(3000));
  test("a missing or blank audience throws", () => {
    expect(() => loadConfig({ ACCESS_TEAM_DOMAIN: TEAM })).toThrow(ConfigError);
    expect(() => loadConfig({ ...good, ACCESS_AUD: "  " })).toThrow(ConfigError);
  });
  test("a team domain with a scheme throws", () => {
    expect(() => loadConfig({ ...good, ACCESS_TEAM_DOMAIN: `https://${TEAM}` })).toThrow(ConfigError);
  });
  test("a bad PORT throws instead of defaulting", () => {
    expect(() => loadConfig({ ...good, PORT: "abc" })).toThrow(ConfigError);
  });
});

describe("/health key version", () => {
  test("reports the version the deploy passed, never a value", async () => {
    const res = await call(createApp({ verifier, checks: { db: async () => true }, info: { ask_token_version: keyVersion("3") } }), "/health");
    expect(await res.json()).toMatchObject({ ask_token_version: 3, ok: true, db: true, emitter: { enabled: false } });
  });
  test("reports null when the deploy passed none, and a down check still answers 503", async () => {
    const res = await call(createApp({ verifier, checks: { db: async () => false }, info: { ask_token_version: keyVersion(undefined) } }), "/health");
    expect(res.status).toBe(503);
    expect((await res.json()).ask_token_version).toBeNull();
  });
  test("keyVersion takes only a positive integer", () => {
    expect([keyVersion("12"), keyVersion(" 7 "), keyVersion("0"), keyVersion("abc"), keyVersion("1.5"), keyVersion("")]).toEqual([12, 7, null, null, null, null]);
  });
});

describe("/health", () => {
  test("reports one flag per dependency", async () => {
    const res = await call(createApp({ verifier, checks: { db: async () => true } }), "/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, db: true });
  });
  test("shows the Kafka feed counters, off by default, and a dropping feed does not turn health red", async () => {
    const off = await (await call(createApp({ verifier }), "/health")).json();
    expect(off.emitter).toMatchObject({ enabled: false, droppedFull: 0 });
    const on = createApp({ verifier, emitterStats: () => ({ enabled: true, topic: "llm.calls", buffered: 3, sent: 9, droppedFull: 2, droppedFailed: 1, lastError: "broker down" }) });
    const res = await call(on, "/health");
    expect(res.status).toBe(200);
    expect((await res.json()).emitter).toMatchObject({ enabled: true, droppedFull: 2, droppedFailed: 1 });
  });
  test("a down dependency is a 503 with its flag false", async () => {
    const res = await call(createApp({ verifier, checks: { db: async () => false } }), "/health");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, db: false });
  });
  test("/api/health is the same route", async () => {
    expect((await call(createApp({ verifier, checks: { db: async () => false } }), "/api/health")).status).toBe(503);
  });
  test("a check that never answers is down, not a hang", async () => {
    const hang = () => new Promise<boolean>(() => {});
    expect((await call(createApp({ verifier, checks: { db: hang } }), "/health")).status).toBe(503);
  }, 6000);
  test("a check that throws synchronously is down", async () => {
    const res = await call(createApp({ verifier, checks: { db: () => { throw new Error("unavailable"); } } }), "/health");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, db: false });
  });
  test("a check that throws is down, never up", async () => {
    const boom = async () => { throw new Error("refused"); };
    expect((await call(createApp({ verifier, checks: { db: boom } }), "/health")).status).toBe(503);
  });
});

describe("Cloudflare Access JWT", () => {
  const app = createApp({ verifier });
  test("no token is 401", async () => expect((await call(app, "/api/me")).status).toBe(401));
  test("the wrong audience is 401", async () => {
    expect((await call(app, "/api/me", await token({ aud: ["other"] }))).status).toBe(401);
  });
  test("the wrong issuer is 401", async () => {
    expect((await call(app, "/api/me", await token({ iss: "https://evil.example.test" }))).status).toBe(401);
  });
  test("an expired token is 401", async () => {
    expect((await call(app, "/api/me", await token({ exp: 1 }))).status).toBe(401);
  });
  test("a token signed by another key is 401", async () => {
    const other = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const [h, p] = (await token()).split(".");
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", other.privateKey, new TextEncoder().encode(`${h}.${p}`));
    expect((await call(app, "/api/me", `${h}.${p}.${b64(sig)}`)).status).toBe(401);
  });
  test("a payload edited after signing is 401", async () => {
    const [h, , s] = (await token()).split(".");
    const forged = b64(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], exp: Math.floor(Date.now() / 1000) + 600, email: "evil@example.test" }));
    expect((await call(app, "/api/me", `${h}.${forged}.${s}`)).status).toBe(401);
  });
  test("an unknown kid is 401", async () => {
    const [, p, s] = (await token()).split(".");
    expect((await call(app, "/api/me", `${b64(JSON.stringify({ alg: "RS256", kid: "nope" }))}.${p}.${s}`)).status).toBe(401);
  });
  test("alg none and HS256 are 401", async () => {
    const [, p] = (await token()).split(".");
    for (const alg of ["none", "HS256"]) {
      expect((await call(app, "/api/me", `${b64(JSON.stringify({ alg, kid: "k1" }))}.${p}.${b64("x")}`)).status).toBe(401);
    }
  });
  test("a plain identity header is not trusted", async () => {
    const res = await app(new Request("http://x/api/me", { headers: { "cf-access-authenticated-user-email": "me@example.test" } }));
    expect(res.status).toBe(401);
  });
  test("a valid token reaches the route", async () => {
    const res = await call(app, "/api/me", await token());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: "me@example.test" });
  });
  test("an unknown path is 404 once authenticated", async () => {
    expect((await call(app, "/nope", await token())).status).toBe(404);
  });
});

describe("llm routes", () => {
  const mk = () => {
    const tracker = new Tracker({ line: () => {} });
    const gateway = new Gateway({
      tracker,
      hostedMonthlyCapUsd: 100,
      providers: { ollama: { model: "m", concurrency: 1, usdPerMTokIn: 0, usdPerMTokOut: 0, timeoutMs: 500, call: async () => ({ text: "hi", tokensIn: 3, tokensOut: 2 }) } },
    });
    return createApp({ verifier, llm: { gateway, tracker, askToken: "tok", capUsd: 100 } });
  };
  const ask = (app: ReturnType<typeof createApp>, body: unknown, auth = "Bearer tok") =>
    app(new Request("http://x/v1/ask", { method: "POST", headers: { authorization: auth }, body: JSON.stringify(body) }));

  test("ask refuses a wrong or missing bearer", async () => {
    expect((await ask(mk(), { caller: "t", provider: "ollama", prompt: "p" }, "Bearer no")).status).toBe(401);
  });
  test("ask accepts the hosted provider names and refuses a lane that is not configured", async () => {
    const r = await ask(mk(), { caller: "t", provider: "sonnet", prompt: "p" });
    expect(r.status).toBe(502);
    expect(((await r.json()) as { record: { error: string } }).record.error).toContain("not configured");
  });
  test("/v1/usage returns the totals to a bearer and nothing without one", async () => {
    const usage = (auth: string) => mk()(new Request("http://x/v1/usage", { headers: { authorization: auth } }));
    expect((await usage("Bearer no")).status).toBe(401);
    const r = await usage("Bearer tok");
    expect(await r.json()).toMatchObject({ capUsd: 100, hostedSpendUsd: 0, remainingUsd: 100 });
  });
  test("usage reports the latest link status", async () => {
    const tracker = new Tracker({ line: () => {} });
    const gateway = new Gateway({ tracker, hostedMonthlyCapUsd: 100, providers: {} });
    const status = { probed_at: "t", examined: 2, ollama: { up: true, ms: 1 }, anthropic: { enabled: true, key: "loaded", key_loaded_at: null, connected: true } } as const;
    const app = createApp({ verifier, llm: { gateway, tracker, askToken: "tok", capUsd: 100, links: () => status as never } });
    const u = (await (await call(app, "/api/llm/usage", await token())).json()) as { links: { anthropic: { connected: boolean } } };
    expect(u.links.anthropic.connected).toBe(true);
  });
  test("ask refuses unknown fields and bad providers", async () => {
    expect((await ask(mk(), { caller: "t", provider: "ollama", prompt: "p", extra: 1 })).status).toBe(400);
    expect((await ask(mk(), { caller: "t", provider: "gpt", prompt: "p" })).status).toBe(400);
  });
  test("ask runs, audits, and the audit routes need an Access token", async () => {
    const app = mk();
    const r = await ask(app, { caller: "t", provider: "ollama", prompt: "p" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { text: string }).text).toBe("hi");
    expect((await call(app, "/api/llm/calls")).status).toBe(401);
    const c = await call(app, "/api/llm/calls", await token());
    expect(((await c.json()) as { examined: number }).examined).toBe(1);
    const u = await call(app, "/api/llm/usage", await token());
    expect(u.status).toBe(200);
  });
  const rec = (app: ReturnType<typeof createApp>, body: unknown, auth = "Bearer tok") =>
    app(new Request("http://x/v1/record", { method: "POST", headers: { authorization: auth }, body: JSON.stringify(body) }));
  const goodRec = { caller: "codex-review", model: "gpt-5-codex", effort: "high", seconds: 142.6, result: "ok", requestId: "iac-995-abc" };
  test("record refuses a wrong bearer, unknown fields and bad values", async () => {
    expect((await rec(mk(), goodRec, "Bearer no")).status).toBe(401);
    expect((await rec(mk(), { ...goodRec, text: "findings" })).status).toBe(400);
    expect((await rec(mk(), { ...goodRec, effort: "max" })).status).toBe(400);
    expect((await rec(mk(), { ...goodRec, seconds: -1 })).status).toBe(400);
    expect((await rec(mk(), { ...goodRec, result: "weird" })).status).toBe(400);
    expect((await rec(mk(), { ...goodRec, requestId: undefined })).status).toBe(400);
  });
  test("record writes one codex call with no text, tokens or cost, and a replay is a duplicate", async () => {
    const app = mk();
    const a = await rec(app, goodRec);
    expect(a.status).toBe(201);
    const again = await rec(app, goodRec);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { duplicate: boolean }).duplicate).toBe(true);
    const c = (await (await call(app, "/api/llm/calls", await token())).json()) as { calls: Array<Record<string, unknown>> };
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toMatchObject({ provider: "codex", model: "gpt-5-codex:high", latencyMs: 142600, costUsd: 0, tokensIn: 0, result: "ok" });
  });
  test("record refuses a body over 4 KB", async () => {
    expect((await rec(mk(), { ...goodRec, requestId: "x".repeat(5000) })).status).toBe(413);
  });
  test("a record never collides with a hosted call that reuses the caller and request id", async () => {
    const app = mk();
    await rec(app, goodRec);
    const r = await ask(app, { caller: goodRec.caller, provider: "ollama", prompt: "p", requestId: goodRec.requestId });
    expect(r.status).toBe(200);
    const c = (await (await call(app, "/api/llm/calls", await token())).json()) as { calls: unknown[] };
    expect(c.calls).toHaveLength(2);
  });
  test("a rate-limited run records as an error with its reason", async () => {
    const app = mk();
    await rec(app, { ...goodRec, result: "rate_limited" });
    const c = (await (await call(app, "/api/llm/calls", await token())).json()) as { calls: Array<Record<string, unknown>> };
    expect(c.calls[0]).toMatchObject({ result: "error", error: "rate_limited" });
  });
  const chat = (app: ReturnType<typeof createApp>, body: unknown, auth = "Bearer tok") =>
    app(new Request("http://x/v1/chat", { method: "POST", headers: { authorization: auth }, body: JSON.stringify(body) }));
  const mkChat = () => {
    const tracker = new Tracker({ line: () => {} });
    const seen: unknown[] = [];
    const gateway = new Gateway({
      tracker,
      hostedMonthlyCapUsd: 100,
      providers: {
        ollama: {
          model: "m", concurrency: 1, usdPerMTokIn: 0, usdPerMTokOut: 0, timeoutMs: 500,
          call: async (req) => { seen.push(req.chat); return { text: "", message: { role: "assistant", content: "", tool_calls: [{ function: { name: "t", arguments: {} } }] }, doneReason: "stop", tokensIn: 5, tokensOut: 1 }; },
        },
      },
    });
    return { app: createApp({ verifier, llm: { gateway, tracker, askToken: "tok", capUsd: 100 } }), tracker, seen };
  };
  const ok = { caller: "lab-agent", messages: [{ role: "user", content: "hi" }] };

  test("chat refuses a wrong bearer, unknown fields, a model choice, and bad shapes", async () => {
    const { app } = mkChat();
    expect((await chat(app, ok, "Bearer no")).status).toBe(401);
    expect((await chat(app, { ...ok, model: "other" })).status).toBe(400);
    expect((await chat(app, { ...ok, messages: [] })).status).toBe(400);
    expect((await chat(app, { ...ok, messages: ["x"] })).status).toBe(400);
    expect((await chat(app, { ...ok, format: "xml" })).status).toBe(400);
    expect((await chat(app, { ...ok, numCtx: 10 })).status).toBe(400);
    expect((await chat(app, { ...ok, caller: "Bad Caller" })).status).toBe(400);
  });
  test("chat refuses an oversized body", async () => {
    const { app } = mkChat();
    expect((await chat(app, { ...ok, messages: [{ role: "user", content: "x".repeat(210_000) }] })).status).toBe(413);
  });
  test("chat passes messages and tools through, returns tool calls, and audits a tool-only reply", async () => {
    const { app, tracker, seen } = mkChat();
    const r = await chat(app, { ...ok, tools: [{ type: "function", function: { name: "t" } }], numCtx: 8192 });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { toolCalls: Array<{ function: { name: string } }>; tokensIn: number };
    expect(j.toolCalls[0].function.name).toBe("t");
    expect(j.tokensIn).toBe(5);
    expect(seen[0]).toMatchObject({ messages: ok.messages, numCtx: 8192 });
    const rec = tracker.calls()[0];
    expect(rec.caller).toBe("lab-agent");
    expect(rec.responseHash).not.toBe("");
  });
});
