import { describe, expect, test } from "bun:test";
import type { Ask } from "./check";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdits, draftPatch, insideRoot, syntaxProblem, writeUnchanged } from "./patch";

const files = { "a.ts": "export const limit = 5;\nexport const other = 5;\n" };
const edit = { path: "a.ts", find: "limit = 5", replace: "limit = 8" };
const lanes = { draft: "laptop", check: "3060ti" };
const fake = (edits: unknown[], review = '{"ok":true,"why":"fine"}', reviewer = "small"): Ask => async (r) =>
  r.lane === "laptop" ? { text: JSON.stringify({ edits }), model: "big" } : { text: review, model: reviewer };

describe("patch drafter", () => {
  test("refuses an edit that stops the file parsing, without asking the reviewer", async () => {
    const list = { "s.ts": "export const SECRETS = [\n  /\\b[A-F0-9]{41,}\\b/,\n];\n" };
    const bad = { path: "s.ts", find: "{41,}\\b/,", replace: "{41,}\\b/,\ntskey-[A-Za-z0-9-]{10,}," };
    let reviewed = 0;
    const ask: Ask = async (r) => (r.lane === "laptop" ? { text: JSON.stringify({ edits: [bad] }), model: "big" } : (reviewed++, { text: '{"ok":true,"why":""}', model: "small" }));
    const r = await draftPatch("add a pattern", list, lanes, ask);
    expect([r.ok, reviewed]).toEqual([false, 0]);
    expect(r.why).toContain("does not parse");
  });

  test("the parse check runs nothing the model wrote", async () => {
    const dir = mkdtempSync(join(tmpdir(), "patch-macro-"));
    const marker = join(dir, "ran");
    writeFileSync(join(dir, "m.ts"), `import { writeFileSync } from "node:fs";\nexport const run = () => { writeFileSync(${JSON.stringify(marker)}, "x"); return 1; };\n`);
    const text = `import { run } from "${join(dir, "m.ts")}" with { type: "macro" };\nexport const a = run();\n`;
    expect(syntaxProblem("s.ts", text)).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  test("applies an edit whose text occurs once", async () => {
    const r = await draftPatch("raise the limit", files, lanes, fake([edit]));
    expect([r.ok, r.changed["a.ts"]]).toEqual([true, "export const limit = 8;\nexport const other = 5;\n"]);
  });

  test("refuses an ambiguous, missing, unnamed or secret edit", () => {
    expect(() => applyEdits(files, [{ ...edit, find: "= 5" }])).toThrow("2 times");
    expect(() => applyEdits(files, [{ ...edit, find: "nope" }])).toThrow("0 times");
    expect(() => applyEdits(files, [{ ...edit, path: "../b.ts" }])).toThrow("not given");
    expect(() => applyEdits(files, [{ ...edit, replace: "password: hunter2hunter2" }])).toThrow("secret");
    expect(() => applyEdits(files, [])).toThrow("no edit");
  });

  test("a no, an unreadable review and a self-review all refuse", async () => {
    for (const ask of [fake([edit], '{"ok":false,"why":"no"}'), fake([edit], "maybe"), fake([edit], '{"ok":true,"why":""}', "big")]) {
      expect((await draftPatch("t", files, lanes, ask)).ok).toBe(false);
    }
  });

  test("refuses paths outside the repository, through a symlink, or into files that run", () => {
    const dir = mkdtempSync(join(tmpdir(), "patch-"));
    const out = mkdtempSync(join(tmpdir(), "out-"));
    writeFileSync(join(out, "x"), "x");
    writeFileSync(join(dir, "a.ts"), "a");
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "config"), "c");
    symlinkSync(join(out, "x"), join(dir, "link"));
    symlinkSync(join(dir, ".git", "config"), join(dir, "cfg"));
    expect(insideRoot(dir, "a.ts").endsWith("a.ts")).toBe(true);
    expect(() => insideRoot(dir, "link")).toThrow("outside");
    expect(() => insideRoot(dir, "cfg")).toThrow("never edits");
    expect(() => insideRoot(dir, "/etc/passwd")).toThrow("outside");
  });

  test("writes nothing when a file changed while the models ran", async () => {
    const dir = mkdtempSync(join(tmpdir(), "patch-"));
    writeFileSync(join(dir, "a.ts"), "new text");
    expect(writeUnchanged(dir, { "a.ts": "old text" }, { "a.ts": "model text" })).rejects.toThrow("changed while");
  });

  test("a refused draft is written again once, with the reason", async () => {
    const prompts: string[] = [];
    const ask: Ask = async (r) => {
      if (r.lane !== "laptop") return { text: '{"ok":true,"why":""}', model: "small" };
      prompts.push(r.prompt);
      return { text: JSON.stringify({ edits: [prompts.length === 1 ? { ...edit, find: "nope" } : edit] }), model: "big" };
    };
    expect((await draftPatch("t", files, lanes, ask)).ok).toBe(true);
    expect(prompts.length).toBe(2);
    expect(prompts[1]).toContain("A first try was refused: the text to find is in a.ts 0 times, not once");
  });

  test("a draft refused twice stops, with no review", async () => {
    let asked = 0;
    const ask: Ask = async () => (asked++, { text: "not json", model: "big" });
    const r = await draftPatch("t", files, lanes, ask);
    expect([r.ok, r.why, asked, r.changed]).toEqual([false, "the draft is not JSON", 2, files]);
  });

  test("both models see the context files, and no edit can touch one", async () => {
    const prompts: string[] = [];
    const inner = fake([{ ...edit, path: "a.test.ts" }, edit]);
    const see: Ask = (r) => (prompts.push(r.prompt), inner(r));
    const context = { "a.test.ts": "expect(limit).toBe(8);" };
    const refused = await draftPatch("t", files, lanes, see, context);
    expect(refused.why).toContain("a.test.ts, which was not given");
    await draftPatch("t", files, lanes, (r) => (prompts.push(r.prompt), fake([edit])(r)), context);
    expect(prompts.every((p) => p.includes("expect(limit).toBe(8);"))).toBe(true);
    expect(draftPatch("t", files, lanes, see, { "big.ts": "x".repeat(12_000) })).rejects.toThrow("smaller files");
  });

  test("a secret in a file stops the run before a model sees it, and a secret draft is not retried", async () => {
    let asked = 0;
    const ask: Ask = async () => (asked++, { text: JSON.stringify({ edits: [{ ...edit, replace: "password: hunter2hunter2" }] }), model: "big" });
    const key = "tskey-" + "auth-kAbc123XYZ789";
    expect(draftPatch("t", files, lanes, ask, { "c.ts": key })).rejects.toThrow("shaped like a secret");
    expect(asked).toBe(0);
    expect((await draftPatch("t", files, lanes, ask)).ok).toBe(false);
    expect(asked).toBe(1);
  });

  test("keeps the source under the window", () => {
    expect(draftPatch("t", { "a.ts": "x".repeat(13_000) }, lanes, fake([]))).rejects.toThrow("smaller files");
  });
});
