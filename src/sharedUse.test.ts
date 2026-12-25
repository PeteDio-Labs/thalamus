import { describe, expect, test } from "bun:test";
import { createApp } from "./app";
import { createVerifier } from "./auth";
import { parseCallerTokens } from "./callers";
import { Gateway, Tracker } from "./llm";
import { Metrics } from "./metrics";
import { SharedUse } from "./sharedUse";

const T1 = "reflex-token-0123456789abcdef";
const SHARED = "legacy-secret";
const verifier = createVerifier({ teamDomain: "team.example.test", aud: "aud", fetchJwks: async () => ({ keys: [] }) });

function mk() {
  const tracker = new Tracker({ line: () => {} });
  const gateway = new Gateway({
    tracker,
    hostedMonthlyCapUsd: 100,
    providers: { ollama: { model: "m", concurrency: 1, usdPerMTokIn: 0, usdPerMTokOut: 0, timeoutMs: 500, call: async () => ({ text: "hi", tokensIn: 1, tokensOut: 1 }) } },
  });
  const logs: string[] = [];
  const sharedUse = new SharedUse((l) => logs.push(l));
  const app = createApp({ verifier, llm: { gateway, tracker, askToken: SHARED, capUsd: 100, callers: parseCallerTokens(`reflex=${T1}`), sharedUse } });
  const req = (path: string, token: string, body?: unknown) =>
    app(new Request(`http://x${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined }));
  return { req, sharedUse, logs, tracker, gateway };
}

describe("shared token use", () => {
  test("counts the shared token by route and claimed caller, and logs each pair once", async () => {
    const { req, sharedUse, logs } = mk();
    const ask = { caller: "recall", provider: "ollama", prompt: "x" };
    expect((await req("/v1/ask", SHARED, ask)).status).toBe(200);
    expect((await req("/v1/ask", SHARED, ask)).status).toBe(200);
    expect((await req("/v1/usage", SHARED)).status).toBe(200);
    expect(sharedUse.entries()).toEqual([
      { route: "/v1/ask", caller: "recall", count: 2 },
      { route: "/v1/usage", caller: "-", count: 1 },
    ]);
    expect(logs).toEqual(["shared token used: route=/v1/ask caller=recall", "shared token used: route=/v1/usage caller=-"]);
    expect(logs.join()).not.toContain(SHARED);
  });
  test("a per-caller token, a wrong token and a refused name count nothing", async () => {
    const { req, sharedUse } = mk();
    expect((await req("/v1/ask", T1, { provider: "ollama", prompt: "x" })).status).toBe(200);
    expect((await req("/v1/usage", "wrong")).status).toBe(401);
    expect((await req("/v1/ask", SHARED, { caller: "reflex", provider: "ollama", prompt: "x" })).status).toBe(403);
    expect(sharedUse.entries()).toEqual([]);
  });
  test("a batch read counts the query's caller, but not a name that has its own token", async () => {
    const tracker = new Tracker({ line: () => {} });
    const gateway = new Gateway({ tracker, hostedMonthlyCapUsd: 100, providers: {} });
    const sharedUse = new SharedUse(() => {});
    const batcher = { fetch: async () => ({ ok: false, status: 404, error: "no" }) } as never;
    const app = createApp({ verifier, llm: { gateway, tracker, askToken: SHARED, capUsd: 100, callers: parseCallerTokens(`reflex=${T1}`), sharedUse, batcher } });
    for (const q of ["recall", "reflex"]) await app(new Request(`http://x/v1/batch/b1?caller=${q}`, { headers: { authorization: `Bearer ${SHARED}` } }));
    expect(sharedUse.entries()).toEqual([
      { route: "/v1/batch", caller: "recall", count: 1 },
      { route: "/v1/batch", caller: "-", count: 1 },
    ]);
  });
  test("caller names past the bound share one series", () => {
    const u = new SharedUse(() => {});
    for (let i = 0; i < 60; i++) u.note("/v1/ask", `c${i}`);
    u.note("/v1/ask", "c0");
    const e = u.entries();
    expect(e).toHaveLength(51);
    expect(e.find((x) => x.caller === "other")?.count).toBe(10);
    expect(e.find((x) => x.caller === "c0")?.count).toBe(2);
  });
  test("/metrics shows the count", async () => {
    const { req, sharedUse, tracker, gateway } = mk();
    await req("/v1/usage", SHARED);
    const text = await new Metrics({ tracker, gateway, capUsd: 100, sharedUse }).render();
    expect(text).toContain('thalamus_shared_token_requests_total{route="/v1/usage",caller="-"} 1');
  });
});
