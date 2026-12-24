import { describe, expect, test } from "bun:test";
import { createApp } from "./app";
import { createVerifier } from "./auth";
import { CallerTokenError, identify, parseCallerAliases, parseCallerTokens } from "./callers";
import { Gateway, Tracker } from "./llm";

const T1 = "reflex-token-0123456789abcdef";
const T2 = "pulse-token-0123456789abcdef0";

describe("parseCallerTokens", () => {
  test("unset or blank is no per-caller tokens", () => {
    expect(parseCallerTokens(undefined).entries).toHaveLength(0);
    expect(parseCallerTokens("  ").entries).toHaveLength(0);
  });
  test("reads two callers", () => {
    expect(parseCallerTokens(`reflex=${T1}, pulse=${T2}`).entries.map((e) => e.caller)).toEqual(["reflex", "pulse"]);
  });
  test("a bare token in the list is never echoed in the error", () => {
    try {
      parseCallerTokens(T1);
      throw new Error("did not throw");
    } catch (e) {
      expect((e as Error).message).not.toContain(T1.slice(0, 8));
    }
  });
  test("a malformed entry throws instead of being skipped", () => {
    for (const bad of ["reflex", `=${T1}`, `Bad Name=${T1}`, "reflex=short", `reflex=${T1},reflex=${T2}`, `a=${T1},b=${T1}`]) {
      expect(() => parseCallerTokens(bad)).toThrow(CallerTokenError);
    }
  });
});

describe("identify", () => {
  const auth = parseCallerTokens(`reflex=${T1},pulse=${T2}`);
  const req = (h?: string) => new Request("http://x", { headers: h ? { authorization: h } : {} });
  test("a caller token names its caller", () => {
    expect(identify(req(`Bearer ${T2}`), auth, "")).toEqual({ kind: "caller", caller: "pulse" });
  });
  test("the legacy token is legacy, and only when set", () => {
    expect(identify(req("Bearer legacy-secret"), auth, "legacy-secret")).toEqual({ kind: "legacy" });
    expect(identify(req("Bearer legacy-secret"), auth, "")).toBeNull();
  });
  test("no bearer or a wrong one is null", () => {
    expect(identify(req(), auth, "legacy-secret")).toBeNull();
    expect(identify(req("Bearer nope"), auth, "legacy-secret")).toBeNull();
  });
});

describe("parseCallerAliases", () => {
  const auth = parseCallerTokens(`reflex=${T1},pulse=${T2}`);
  test("unset is none, and a list maps each name to its owner", () => {
    expect(parseCallerAliases(undefined, auth).size).toBe(0);
    expect([...parseCallerAliases("desk-review=reflex, lab-agent=pulse", auth)]).toEqual([["desk-review", "reflex"], ["lab-agent", "pulse"]]);
  });
  test("a bad entry, an owner without a token, a token holder's name or a duplicate throws", () => {
    for (const bad of ["desk-review", "a=reflex=b", "Bad=reflex", "x=nobody", "pulse=reflex", "x=reflex,x=pulse"]) {
      expect(() => parseCallerAliases(bad, auth)).toThrow(CallerTokenError);
    }
  });
});

describe("routes with caller tokens", () => {
  const verifier = createVerifier({ teamDomain: "t.example.test", aud: "a", fetchJwks: async () => ({ keys: [] }) });
  const lines: string[] = [];
  const mk = (aliasList?: string) => {
    const callers = parseCallerTokens(`reflex=${T1}`);
    callers.aliases = parseCallerAliases(aliasList, callers);
    const tracker = new Tracker({ line: (l: string) => lines.push(l) });
    const gateway = new Gateway({
      tracker,
      hostedMonthlyCapUsd: 100,
      providers: { ollama: { model: "m", concurrency: 1, usdPerMTokIn: 0, usdPerMTokOut: 0, timeoutMs: 500, call: async () => ({ text: "hi", tokensIn: 1, tokensOut: 1 }) } },
    });
    return createApp({ verifier, llm: { gateway, tracker, askToken: "legacy-secret", capUsd: 100, callers } });
  };
  const ask = (app: ReturnType<typeof createApp>, body: unknown, token: string) =>
    app(new Request("http://x/v1/ask", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));

  test("the token fixes the caller when the body omits it", async () => {
    const res = await ask(mk(), { provider: "ollama", prompt: "x" }, T1);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record: { caller: string } }).record.caller).toBe("reflex");
  });
  test("a body that names another caller is 403", async () => {
    expect((await ask(mk(), { caller: "pulse", provider: "ollama", prompt: "x" }, T1)).status).toBe(403);
  });
  const rec = (body: unknown, token: string) =>
    mk()(new Request("http://x/v1/record", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  const goodRec = { model: "gpt-5-codex", effort: "high", seconds: 1, result: "ok", requestId: "r-1" };
  test("record: a per-caller token fixes the caller, and another caller's name is 403", async () => {
    expect((await rec({ ...goodRec, caller: "pulse" }, T1)).status).toBe(403);
    const ok = await rec(goodRec, T1);
    expect(ok.status).toBe(201);
  });
  test("record: the legacy token still names its caller in the body, and needs one", async () => {
    expect((await rec({ ...goodRec, caller: "codex-review" }, "legacy-secret")).status).toBe(201);
    expect((await rec(goodRec, "legacy-secret")).status).toBe(400);
  });
  test("record: the legacy token cannot record as a caller that has its own token", async () => {
    expect((await rec({ ...goodRec, caller: "reflex" }, "legacy-secret")).status).toBe(403);
  });
  test("a matching body caller is accepted", async () => {
    expect((await ask(mk(), { caller: "reflex", provider: "ollama", prompt: "x" }, T1)).status).toBe(200);
  });
  test("the legacy token still needs a body caller", async () => {
    expect((await ask(mk(), { provider: "ollama", prompt: "x" }, "legacy-secret")).status).toBe(400);
    expect((await ask(mk(), { caller: "old", provider: "ollama", prompt: "x" }, "legacy-secret")).status).toBe(200);
  });
  test("the legacy token cannot borrow a caller that has its own token", async () => {
    expect((await ask(mk(), { caller: "reflex", provider: "ollama", prompt: "x" }, "legacy-secret")).status).toBe(403);
  });
  test("/v1/chat applies the same rules", async () => {
    const chat = (body: unknown, token: string) =>
      mk()(new Request("http://x/v1/chat", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    const msgs = [{ role: "user", content: "x" }];
    expect((await chat({ caller: "pulse", messages: msgs }, T1)).status).toBe(403);
    expect((await chat({ messages: msgs }, "wrong")).status).toBe(401);
    expect((await chat({ messages: msgs }, T1)).status).toBe(200);
  });
  test("a token records under its alias, and no other token's name", async () => {
    const app = mk("desk-review=reflex");
    const res = await ask(app, { caller: "desk-review", provider: "ollama", prompt: "x" }, T1);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record: { caller: string } }).record.caller).toBe("desk-review");
    expect((await ask(app, { caller: "kuma-triage", provider: "ollama", prompt: "x" }, T1)).status).toBe(403);
    expect((await ask(mk(), { caller: "desk-review", provider: "ollama", prompt: "x" }, T1)).status).toBe(403);
  });
  test("aliases hold on /v1/chat, /v1/record and the legacy token", async () => {
    const app = mk("desk-review=reflex");
    const post = (path: string, body: unknown, token: string) =>
      app(new Request(`http://x${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    const messages = [{ role: "user", content: "x" }];
    expect((await post("/v1/chat", { caller: "desk-review", messages }, T1)).status).toBe(200);
    expect((await post("/v1/record", { ...goodRec, caller: "desk-review" }, T1)).status).toBe(201);
    expect((await post("/v1/ask", { caller: "desk-review", provider: "ollama", prompt: "x" }, "legacy-secret")).status).toBe(403);
    expect((await post("/v1/record", { ...goodRec, caller: "desk-review" }, "legacy-secret")).status).toBe(403);
  });
  test("a bare token with no Bearer prefix is 401", async () => {
    const r = await mk()(new Request("http://x/v1/ask", { method: "POST", headers: { authorization: T1 }, body: JSON.stringify({ provider: "ollama", prompt: "x" }) }));
    expect(r.status).toBe(401);
  });
  test("an unknown token is 401", async () => {
    expect((await ask(mk(), { provider: "ollama", prompt: "x" }, "wrong")).status).toBe(401);
  });
});
