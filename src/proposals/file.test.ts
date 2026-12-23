import { describe, expect, test } from "bun:test";
import type { Result } from "./check";
import { toIntents } from "./file";

const claim = { text: "Monitor <b> is down", chunk: "C1", quote: 'status "down" since 06:03' };
const item = { name: "Look\n::at it", body: "<script>x</script>", claims: [1] };
const result: Result = {
  draft: { title: "t", summary: "s", risk: "r", rollback: "b", claims: [claim], items: [item] },
  verdicts: [{ claim, passed: true, why: "" }],
  items: [item],
  held: [],
  passed: true,
};

describe("filer", () => {
  test("builds an epic and one create per passed ticket, with model text escaped", () => {
    const out = toIntents(result, new Date("2026-12-22T18:30:00.123Z"));
    expect(out.map((i) => [i.op, i.id.endsWith("-0") || i.id.endsWith("-1"), i.created])).toEqual([
      ["create", true, "2026-12-22T18:30:00Z"],
      ["create", true, "2026-12-22T18:30:00Z"],
    ]);
    expect(out[1]!.name).toBe("GPU draft: Look ::at it");
    expect(out[1]!.fields.description_html).not.toContain("<script>");
    expect(out[1]!.fields.description_html).toContain("&lt;b&gt; is down");
    expect(out[0]!.fields.parent).toBeUndefined();
    expect(out.slice(1).every((i) => i.fields.parent === `intent:${out[0]!.id}`)).toBe(true);
  });

  test("files the kept tickets and names what no ticket does", () => {
    const [epic] = toIntents({ ...result, passed: false, needs: [{ result: "a <check>", met: false }, { result: "done", met: true }] }, new Date(0));
    expect(epic!.fields.description_html).toContain("No ticket does this yet:</b></p><ul><li>a &lt;check&gt;</li></ul>");
  });

  test("the same proposal gives the same ids", () => {
    expect(toIntents(result, new Date(0))[0]!.id).toBe(toIntents(result, new Date())[0]!.id);
  });

  test("refuses text shaped like a secret", () => {
    const fake = "x1".repeat(12);
    for (const body of ["password: hunter2hunter2", `hvs.${fake}`, `VAULT_TOKEN=${fake}`, `PLEX_TOKEN: ${fake}`, `"password": "${fake}"`, "postgres://app:hunter2@db/x", "redis://:hunter2@db", `secret_id=${fake}`, `SEARCH_TOKENS=caller:${fake}`, `plane_api_${fake}`, `<ApiKey>${fake}</ApiKey>`, "root@pam!ci=12345678-1234-1234-1234-123456789012", `M${fake}.abcdef.${fake}${fake}`]) {
      expect(() => toIntents({ ...result, items: [{ ...item, body }] }, new Date())).toThrow("secret");
    }
    expect(() => toIntents({ ...result, items: [{ ...item, body: "Read the token from Vault; see commit 8cf1ce2af76ffdc62706814ed15872664916b771" }] }, new Date())).not.toThrow();
    for (const body of ["Secrets: HashiCorp Vault at .223", "tokens: prompt and completion counts", "max_tokens: 200000"]) {
      expect(() => toIntents({ ...result, items: [{ ...item, body }] }, new Date())).not.toThrow();
    }
  });

  test("files nothing when nothing passed or the draft floods", () => {
    expect(() => toIntents({ ...result, items: [], passed: false }, new Date())).toThrow("nothing to file");
    expect(() => toIntents({ ...result, items: Array(7).fill(item) }, new Date())).toThrow("at most 6");
  });
});
