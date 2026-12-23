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

  test("keeps the source under the window", () => {
    expect(draftPatch("t", { "a.ts": "x".repeat(13_000) }, lanes, fake([]))).rejects.toThrow("smaller files");
  });
});
