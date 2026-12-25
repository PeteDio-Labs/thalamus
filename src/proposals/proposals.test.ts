import { describe, expect, test } from "bun:test";
import { cite, draftSchema, judge, parseDraft, quoteProblem, readDraft, type Ask } from "./check";
import { gatewayAsk } from "./gateway-ask";
import { DOC_CHARS, mainDoc, PACK_CHARS, PACK_CHUNKS, wholeDoc, pack, prometheus, recall, recallMode, split } from "./pack";

const chunks = [{ id: "C1", ref: "recall:vault:Systems/backups.md", text: "The nightly backup job runs on pve03\nand skips guest 223 since November." }];
const claim = { text: "Backups skip guest 223", chunk: "C1", quote: "runs on pve03 and skips guest 223" };

describe("pack", () => {
  test("splits on line breaks and keeps every part under the limit", () => {
    const parts = split(`${"a".repeat(1000)}\n${"b".repeat(1500)}`, 1800);
    expect(parts).toEqual(["a".repeat(1000), "b".repeat(1500)]);
  });

  test("stops at the chunk and character budgets and says what it dropped", () => {
    const many = pack(Array.from({ length: PACK_CHUNKS + 4 }, (_, i) => ({ ref: `r${i}`, text: "x" })));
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

  test("fails a judge that is the drafting model", async () => {
    const same: Ask = async () => ({ text: '{"supported":true,"why":""}', model: "big" });
    expect((await judge(claim, chunks, "b", "big", same)).why).toContain("drafting model");
  });

  test("every chunk of a live read keeps its read time", () => {
    const r = pack([{ ref: "live", header: "Live read at noon", text: "line\n".repeat(800) }]);
    expect(r.chunks.length).toBeGreaterThan(1);
    expect(r.chunks.every((c) => c.text.startsWith("Live read at noon") && c.text.length <= 1800)).toBe(true);
  });

  test("refuses an empty pack and a malformed draft", async () => {
    const ask: Ask = async () => ({ text: "{}", model: "big" });
    expect(readDraft([], "g", "- x", "a", ask)).rejects.toThrow("empty");
    expect(readDraft(chunks, "g", "- x", "a", ask)).rejects.toThrow("shape");
    expect(() => parseDraft(JSON.stringify({ title: "t", summary: "s", risk: "r", rollback: "b", claims: Array(13).fill(claim) }))).toThrow("more claims");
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

describe("a whole document", () => {
  const s = (ref: string, text = "t") => ({ ref, text });
  const doc = "repo:r/docs/n8n.md";

  test("is chosen when the searches keep landing on it, counting each section once", () => {
    expect(mainDoc([[s(`recall:${doc}#2`), s("recall:vault:Hosts/224.md#0")], [s(`recall:${doc}#2`), s(`recall:${doc}#6`)], [s(`recall:${doc}#1`)]])).toBe(doc);
    expect(mainDoc([[s(`recall:${doc}#2`)], [s(`recall:${doc}#2`), s(`recall:${doc}#6`), s("recall:plane:PET-1#0"), s("live:prometheus:up")]])).toBeNull();
  });

  test("is read in order, and left to search when it is long", async () => {
    const urls: string[] = [];
    const answer = (chunks: unknown, status = 200) => async (url: string) => (urls.push(url), Response.json({ chunks }, { status }));
    expect(await wholeDoc("http://r/", "t", doc, answer([{ id: `${doc}#0`, text: "a" }, { id: `${doc}#1`, text: "b" }]))).toEqual([s(`recall:${doc}#0`, "a"), s(`recall:${doc}#1`, "b")]);
    expect(urls[0]).toBe("http://r/api/doc?source=repo&ref=r%2Fdocs%2Fn8n.md");
    expect(await wholeDoc("http://r", "t", doc, answer([{ id: `${doc}#0`, text: "x".repeat(DOC_CHARS + 1) }]))).toEqual([]);
    expect(await wholeDoc("http://r", "t", doc, answer([], 404))).toEqual([]);
    expect(await wholeDoc("http://r", "t", doc, answer(Array.from({ length: 9 }, (_, i) => ({ id: `${doc}#${i}`, text: "x" }))))).toEqual([]);
    await expect(wholeDoc("http://r", "t", doc, answer([], 500))).rejects.toThrow("answered 500");
  });
});
