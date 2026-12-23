import { describe, expect, test, setSystemTime } from "bun:test";
import { createMetricsApp, Metrics } from "./metrics";
import { Gateway, OllamaPool, Tracker, parseLanes } from "./llm";
import { traceFrom } from "./trace";

const ollamaOk = { message: { content: "hi" }, prompt_eval_count: 7, eval_count: 3 };

function setup(down: string[] = []) {
  const f = (async (u: string) => {
    const host = new URL(u).host;
    if (down.includes(host)) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    if (u.endsWith("/api/version")) return Response.json({ version: "0" });
    return Response.json(ollamaOk);
  }) as unknown as typeof fetch;
  const lanes = parseLanes("a=http://a:1,b=http://b:1", "m");
  const pool = new OllamaPool(lanes, { fetchImpl: f });
  const tracker = new Tracker({ line: () => {} });
  const gateway = new Gateway({
    tracker,
    hostedMonthlyCapUsd: 10,
    providers: { ollama: { model: "m", call: pool.call, concurrency: 2, usdPerMTokIn: 0, usdPerMTokOut: 0, timeoutMs: 5000, lanes: ["a", "b"] } },
  });
  const metrics = new Metrics({ tracker, gateway, capUsd: 10, pool, fetchImpl: f });
  return { gateway, metrics, tracker };
}

describe("trace ids", () => {
  test("a valid x-trace-id is read and a bad one is dropped", () => {
    expect(traceFrom(new Request("http://x", { headers: { "x-trace-id": "kuma-123_a:b.c" } }))).toBe("kuma-123_a:b.c");
    expect(traceFrom(new Request("http://x", { headers: { "x-trace-id": "bad id" } }))).toBeUndefined();
    expect(traceFrom(new Request("http://x", { headers: { "x-trace-id": "x".repeat(65) } }))).toBeUndefined();
    expect(traceFrom(new Request("http://x"))).toBeUndefined();
  });

  test("the audit record carries the trace id and the lanes tried", async () => {
    const { gateway } = setup(["a:1"]);
    const r = await gateway.ask({ caller: "triage", provider: "ollama", prompt: "p", traceId: "alert-42", lane: "a" }).catch((e) => e);
    // Pinned to a refused lane: an error record that still names the trace and the hop.
    expect(r.record.traceId).toBe("alert-42");
    expect(r.record.hops).toEqual(["a"]);
    const ok = await gateway.ask({ caller: "triage", provider: "ollama", prompt: "p", requestId: "req-1" });
    expect(ok.record.traceId).toBe("req-1");
    expect(ok.record.hops).toHaveLength(1);
  });

  test("a failover shows every lane tried", async () => {
    const { gateway } = setup(["a:1"]);
    // The pool starts at lane a, which refuses, so the call lands on b and both are hops.
    const r = await gateway.ask({ caller: "triage", provider: "ollama", prompt: "p", traceId: "t1" });
    expect(r.ok).toBe(true);
    expect(r.record.lane).toBe("b");
    expect(r.record.hops).toEqual(["a", "b"]);
  });
});

describe("metrics", () => {
  test("counts calls, tokens and failovers, and says what each lane does now", async () => {
    const { gateway, metrics } = setup(["a:1"]);
    await gateway.ask({ caller: "triage", provider: "ollama", prompt: "p", traceId: "t1" });
    const text = await metrics.render();
    expect(text).toContain('thalamus_calls_total{caller="triage",provider="ollama",lane="b",result="ok"} 1');
    expect(text).toContain('thalamus_tokens_total{caller="triage",provider="ollama",lane="b",direction="in"} 7');
    expect(text).toContain('thalamus_tokens_total{caller="triage",provider="ollama",lane="b",direction="out"} 3');
    expect(text).toContain("thalamus_failovers_total 1");
    expect(text).toContain('thalamus_lane_up{lane="a",model="m"} 0');
    expect(text).toContain('thalamus_lane_up{lane="b",model="m"} 1');
    expect(text).toContain("thalamus_hosted_cap_usd 10");
    expect(text).toContain('thalamus_call_seconds_count{provider="ollama",lane="b"} 1');
    expect(text).not.toContain("t1");
  });

  test("an unconfigured provider still counts as a call", async () => {
    const { gateway, metrics } = setup();
    await gateway.ask({ caller: "x", provider: "haiku", prompt: "p" });
    const text = await metrics.render();
    expect(text).toContain('result="error"');
  });

  test("the metrics listener serves /metrics only", async () => {
    const { metrics } = setup();
    const app = createMetricsApp(metrics);
    const ok = await app(new Request("http://x/metrics"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/plain");
    expect((await app(new Request("http://x/v1/ask", { method: "POST" }))).status).toBe(404);
    expect((await app(new Request("http://x/metrics", { method: "POST" }))).status).toBe(404);
  });
});

describe("trace id safety", () => {
  test("a requestId that is not a safe id is not used as a trace id", async () => {
    const { gateway } = setup();
    const r = await gateway.ask({ caller: "x", provider: "ollama", prompt: "p", requestId: "bad\r\nid" });
    expect(r.record.traceId).toBeUndefined();
  });
});

describe("cortex metrics", () => {
  test("reports each lane's health and the coding mode and lease", async () => {
    const { Cortex } = await import("./cortex/cortex");
    const cortex = new Cortex([
      { id: "laptop", url: "http://l:1", role: "boost", models: { short: "m14" } },
      { id: "3060ti", url: "http://g:1", role: "floor", models: { short: "m8" } },
    ]);
    cortex.health.set("laptop", { up: false, at: 1 });
    const { gateway, tracker } = setup();
    const m = new Metrics({ tracker, gateway, capUsd: 10, cortex });
    const idle = await m.render();
    expect(idle).toContain('thalamus_lane_up{lane="laptop",model="m14"} 0');
    expect(idle).toContain('thalamus_lane_up{lane="3060ti",model="m8"} 1');
    expect(idle).toContain("thalamus_coding_mode 0");
    const end = cortex.begin();
    const busy = await m.render();
    expect(busy).toContain("thalamus_coding_mode 1");
    expect(busy).toContain("thalamus_coder_inflight 1");
    expect(busy).not.toContain("thalamus_coding_mode_since_timestamp_seconds 0");
    end();
  });

  // PET-1083: metric-alerts `thalamus-coding-stuck` reads `thalamus_coding_mode == 1 and time() - since > 3600`.
  test("a forced coding override held for over an hour meets the stuck rule, and clears on auto", async () => {
    const { Cortex } = await import("./cortex/cortex");
    const cortex = new Cortex([{ id: "3060ti", url: "http://g:1", role: "floor", models: { short: "m8" } }]);
    const { gateway, tracker } = setup();
    const m = new Metrics({ tracker, gateway, capUsd: 10, cortex });
    const read = async () => {
      const text = await m.render();
      const value = (name: string) => Number(text.match(new RegExp(`^${name} (\\d+)$`, "m"))![1]);
      return { mode: value("thalamus_coding_mode"), since: value("thalamus_coding_mode_since_timestamp_seconds") };
    };
    const stuck = (r: { mode: number; since: number }) => r.mode === 1 && Date.now() / 1000 - r.since > 3600;
    const start = new Date("2026-12-23T12:00:00Z");
    try {
      setSystemTime(start);
      cortex.setOverride("coding", 90);
      expect(stuck(await read())).toBe(false);
      setSystemTime(new Date(start.getTime() + 61 * 60_000));
      expect(stuck(await read())).toBe(true);
      cortex.setOverride("auto");
      expect(await read()).toEqual({ mode: 0, since: 0 });
    } finally {
      setSystemTime();
    }
  });
});
