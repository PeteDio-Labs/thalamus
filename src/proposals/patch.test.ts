import { describe, expect, test } from "bun:test";
import type { Ask } from "./check";
import { applyEdits, draftPatch, insideRoot } from "./patch";

const files = { "a.ts": "export const limit = 5;\nexport const other = 5;\n" };
const edit = { path: "a.ts", find: "limit = 5", replace: "limit = 8" };
const lanes = { draft: "laptop", check: "3060ti" };
const fake = (edits: unknown[], review = '{"ok":true,"why":"fine"}', reviewer = "small"): Ask => async (r) =>
  r.lane === "laptop" ? { text: JSON.stringify({ edits }), model: "big" } : { text: review, model: reviewer };

describe("patch drafter", () => {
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

  test("keeps paths inside the repository and the source under the window", () => {
    expect(() => insideRoot("/repo", "../etc/passwd")).toThrow("outside");
    expect(() => insideRoot("/repo", "/etc/passwd")).toThrow("outside");
    expect(draftPatch("t", { "a.ts": "x".repeat(13_000) }, lanes, fake([]))).rejects.toThrow("smaller files");
  });
});
