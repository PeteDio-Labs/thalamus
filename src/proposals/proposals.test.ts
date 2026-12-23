import { describe, expect, test } from "bun:test";
import { cite, draftSchema, judge, propose, quoteProblem, type Ask } from "./check";
import { gatewayAsk } from "./gateway-ask";
import { PACK_CHARS, PACK_CHUNKS, pack, prometheus, recall, recallMode, split } from "./pack";

const chunks = [{ id: "C1", ref: "recall:vault:Systems/backups.md", text: "The nightly backup job runs on pve03\nand skips guest 223 since November." }];
const claim = { text: "Backups skip guest 223", chunk: "C1", quote: "runs on pve03 and skips guest 223" };
const draft = (claims: unknown[], items: unknown[]) => JSON.stringify({ title: "t", summary: "s", risk: "r", rollback: "b", claims, items });
const item = (claims: number[]) => ({ name: "n", body: "b", claims });

/** A fake gateway: the first call is the draft, later calls are the judge. */
function fake(first: string, judgeReply: () => string = () => '{"supported":true,"why":"stated"}') {
  const lanes: string[] = [];
  const ask: Ask = async (r) => {
    lanes.push(r.lane);
    return lanes.length === 1 ? { text: first, model: "big" } : { text: judgeReply(), model: "small" };
  };
  return { ask, lanes };
}

describe("pack", () => {
  test("splits on line breaks and keeps every part under the limit", () => {
    const parts = split(`${"a".repeat(1000)}\n${"b".repeat(1500)}`, 1800);
    expect(parts).toEqual(["a".repeat(1000), "b".repeat(1500)]);
  });

  test("stops at the chunk and character budgets and says what it dropped", () => {
    const many = pack(Array.from({ length: 12 }, (_, i) => ({ ref: `r${i}`, text: "x" })));
    expect([many.chunks.length, many.dropped]).toEqual([PACK_CHUNKS, 4]);
    const big = pack([{ ref: "big", text: "y".repeat(40_000) }]);
    expect(big.chunks.reduce((n, c) => n + c.text.length, 0)).toBeLessThanOrEqual(PACK_CHARS);
    expect(big.dropped).toBeGreaterThan(0);
  });

  test("asks Recall by meaning, and by both for an exact key or path", () => {
    expect(recallMode("why do the nightly backups fail")).toBe("meaning");
    for (const q of ["what is PET-1268", "read Systems/search.md", "vzdump_log errors", "did #29 merge"]) expect(recallMode(q)).toBe("hybrid");
  });

  test("drops history from what Recall returns, so it cannot crowd out the current docs", async () => {
    const hits = ["vault:Archive/a.md#0", "vault:Claude/threads/b.md#1", "vault:Hosts/224-n8n.md#0", "repo:petedio-iac/docs/runbooks/n8n.md#4"];
    const got = await recall("http://s", "t", "q", 20, async () => Response.json({ results: hits.map((id) => ({ id, ref: id, text: "t" })) }));
    expect(got.map((s) => s.ref)).toEqual(hits.slice(2).map((id) => `recall:${id}`));
  });

  test("a failed or empty read is an error", async () => {
    expect(recall("http://s", "t", "q", 3, async () => new Response("", { status: 502 }))).rejects.toThrow("502");
    expect(recall("http://s", "t", "q", 3, async () => Response.json({}))).rejects.toThrow("result list");
    expect(prometheus("http://p", "up", new Date(), async () => Response.json({ data: { result: [] } }))).rejects.toThrow("no series");
  });
});

describe("fact check", () => {
  test("a quote must be in the cited source", () => {
    expect(quoteProblem(claim, chunks)).toBeNull();
    expect(quoteProblem({ ...claim, text: "The skip may cause failures" }, chunks)).toContain("guesses");
    expect(quoteProblem({ ...claim, text: "Likely the skip breaks it" }, chunks)).toContain("guesses");
    expect(quoteProblem({ ...claim, text: "Backups skip it since May" }, chunks)).toBeNull();
    expect(quoteProblem({ ...claim, chunk: "C9" }, chunks)).toContain("not in the pack");
    expect(quoteProblem({ ...claim, quote: "skips" }, chunks)).toContain("too short");
    expect(quoteProblem({ ...claim, quote: "skips guest 224 since November" }, chunks)).toContain("not in the source");
  });

  test("a made-up quote never reaches the judge, and a broken judge fails the claim", async () => {
    let calls = 0;
    const ask: Ask = async () => (calls++, { text: "not json", model: "small" });
    expect((await judge({ ...claim, quote: "a quote that nobody ever wrote" }, chunks, "b", "big", ask)).passed).toBe(false);
    expect(calls).toBe(0);
    expect((await judge(claim, chunks, "b", "big", ask)).why).toContain("unreadable");
    expect((await judge(claim, chunks, "b", "big", async () => { throw new Error("timeout"); })).passed).toBe(false);
  });

  test("keeps only tickets whose every claim passed, and judges on the other lane", async () => {
    const bad = { ...claim, quote: "a quote that nobody ever wrote" };
    const f = fake(draft([claim, bad], [item([1]), item([1, 2]), item([]), item([7])]));
    const r = await propose("goal", chunks, { draft: "laptop", check: "3060ti" }, f.ask);
    expect([r.items.length, r.held.length, r.passed]).toEqual([1, 3, true]);
    expect(r.held.map((h) => h.why)).toEqual(["claim 2 did not pass", "names no claim", "cites claim 7, which does not exist"]);
    expect(f.lanes).toEqual(["laptop", "3060ti", "3060ti"]);
  });

  test("holds a ticket the judge rejects, and fails a judge that is the drafting model", async () => {
    let n = 0;
    const f = fake(draft([claim], [item([1])]), () => (n++ === 0 ? '{"supported":true,"why":""}' : '{"supported":false,"why":"invents a host"}'));
    const r = await propose("goal", chunks, { draft: "laptop", check: "3060ti" }, f.ask);
    expect([r.items.length, r.held.length]).toEqual([0, 1]);
    expect(r.held[0]!.why).toBe("invents a host");
    const same: Ask = async () => ({ text: '{"supported":true,"why":""}', model: "big" });
    expect((await judge(claim, chunks, "b", "big", same)).why).toContain("drafting model");
  });

  test("every chunk of a live read keeps its read time", () => {
    const r = pack([{ ref: "live", header: "Live read at noon", text: "line\n".repeat(800) }]);
    expect(r.chunks.length).toBeGreaterThan(1);
    expect(r.chunks.every((c) => c.text.startsWith("Live read at noon") && c.text.length <= 1800)).toBe(true);
  });

  test("refuses an empty pack, a single lane and a malformed draft", async () => {
    const f = fake("{}");
    expect(propose("g", [], { draft: "a", check: "b" }, f.ask)).rejects.toThrow("empty");
    expect(propose("g", chunks, { draft: "a", check: "a" }, f.ask)).rejects.toThrow("different lanes");
    expect(propose("g", chunks, { draft: "a", check: "b" }, f.ask)).rejects.toThrow("shape");
    expect(propose("g", chunks, { draft: "a", check: "b" }, fake(draft(Array(13).fill(claim), [])).ask)).rejects.toThrow("more claims");
  });

  test("the gateway client names its caller, and a header that fills a chunk is an error", async () => {
    let sent: { caller?: string } = {};
    const ask = gatewayAsk("http://t", "k", async (_u, init) => ((sent = JSON.parse(init!.body as string)), Response.json({ ok: true, text: "x", record: { model: "m" } })));
    await ask({ lane: "a", system: "s", prompt: "p", jsonSchema: {}, numCtx: 4096, maxTokens: 1, priority: 5 });
    expect(sent.caller).toBe("proposals");
    expect(() => pack([{ ref: "live", header: "h".repeat(1800), text: "t" }])).toThrow("no room");
  });

  test("the gateway client reports a failed call", async () => {
    const ask = gatewayAsk("http://t", "k", async () => Response.json({ ok: false, record: { result: "timeout" } }, { status: 502 }));
    expect(ask({ lane: "a", system: "s", prompt: "p", jsonSchema: {}, numCtx: 4096, maxTokens: 1, priority: 5 })).rejects.toThrow("timeout");
  });
});

test("a claim that names the wrong source is pointed at the one holding its quote, and no other", () => {
  const chunks = [{ id: "C1", ref: "a", text: "The fence rejects private addresses from the container." }, { id: "C2", ref: "b", text: "Run the play twice and read changed=0." }];
  const claim = (chunk: string, quote: string) => ({ text: "t", chunk, quote });
  expect(cite(claim("2", chunks[0]!.text), chunks).chunk).toBe("C1");
  expect(cite(claim("C1", chunks[1]!.text), chunks).chunk).toBe("C2");
  expect(cite(claim("3", "This sentence is in no source at all."), chunks).chunk).toBe("3");
  expect(cite(claim("9", "The fence"), chunks).chunk).toBe("9"); // too short to place
  expect(draftSchema(chunks).properties.claims.items.properties.chunk as unknown).toEqual({ type: "string", enum: ["C1", "C2"] });
});

test("a misnumbered claim its quoted source does not support is still held", async () => {
  const chunks = [
    { id: "C1", ref: "a", text: "Restart the container with pct reboot 224." },
    { id: "C2", ref: "b", text: "Run the play twice and read changed=0." },
    { id: "C3", ref: "c", text: "The egress rules survive a reboot of LXC 224." },
  ];
  // The draft numbers its sources like claims: "1" and "2" name no source.
  const draft = {
    title: "t", summary: "s", risk: "r", rollback: "b",
    claims: [
      { text: "The egress rules survive a reboot of LXC 224.", chunk: "1", quote: "Run the play twice and read changed=0." },
      { text: "A second source says so.", chunk: "3", quote: "This sentence appears in no source at all." },
    ],
    items: [{ name: "n1", body: "x", claims: [1] }, { name: "n2", body: "y", claims: [2] }],
  };
  const judged: string[] = [];
  const ask: Ask = async (r) => {
    if (r.lane === "d") return { text: JSON.stringify(draft), model: "d" };
    judged.push(r.prompt);
    // A judge that reads what it is given: yes only if the source itself states the claim.
    const [source, claim] = [/<source[^>]*>\n([\s\S]*?)\n<\/source>/.exec(r.prompt)?.[1] ?? "", /Claim: (.*)/.exec(r.prompt)?.[1] ?? ""];
    return { text: JSON.stringify({ supported: source.includes(claim), why: "read" }), model: "c" };
  };
  const out = await propose("goal", chunks, { draft: "d", check: "c" }, ask);
  expect(out.verdicts.map((v) => v.passed)).toEqual([false, false]);
  expect(out.verdicts[0]!.claim.chunk).toBe("C2"); // placed by its quote, not by its number
  expect(judged).toHaveLength(1); // the quote found nowhere never reaches the judge
  expect(out.items).toEqual([]);
  expect(out.held).toHaveLength(2);
});
