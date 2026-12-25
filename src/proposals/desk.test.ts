import { describe, expect, test } from "bun:test";
import type { Result } from "./check";
import { fileThroughDesk, type Desk } from "./desk";
import { toIntents } from "./file";

const claim = { text: "c", chunk: "C1", quote: "q" };
const item = { name: "n", body: "b", claims: [1] };
const result: Result = { draft: { title: "t\nx", summary: "s", risk: "r", rollback: "  undo\n it ".repeat(60), claims: [claim], items: [item] }, verdicts: [{ claim, passed: true, why: "" }], items: [item], held: [], passed: true };
const ids = toIntents(result, new Date(0)).map((i) => i.id);

function fake(files: Record<string, string> = {}, ahead = "") {
  const ran: string[][] = [];
  const desk: Desk = {
    run(cmd) {
      ran.push(cmd);
      if (cmd[1] === "rev-list") return ahead;
      if (cmd[1] === "ls-files") return Object.keys(files).filter((f) => f.startsWith("changes/")).join("\n");
      return cmd[2] === "new" ? "minted CHG-0042 (read back from origin/main: 1 of 1 file(s))" : "";
    },
    read: (p) => files[p] ?? null,
  };
  return { desk, ran, did: () => ran.map((c) => c[2]!) };
}
const done = (keys: string[]) => Object.fromEntries(keys.map((k, n) => [`queue/done/${ids[n]}.json`, JSON.stringify({ result: `created ${k}` })]));

describe("filing through the desk", () => {
  test("the first run queues every intent and opens no change", () => {
    const f = fake();
    const r = fileThroughDesk(result, f.desk, "claude", new Date(0));
    expect([r.done, f.did()]).toEqual([false, ["-q", "--porcelain", "@{upstream}..HEAD", "add"]]);
  });

  test("waits while the drain has not made every item", () => {
    const f = fake({ ...done(["PET-1"]), [`queue/pending/${ids[1]}.json`]: "{}" });
    const r = fileThroughDesk(result, f.desk, "claude", new Date(0));
    expect([r.done, r.say, f.did()]).toEqual([false, "1 of 2 items exist; run again after the drain", ["-q", "--porcelain", "@{upstream}..HEAD"]]);
  });

  test("opens one change that holds the epic and the tickets, with the rollback on one capped line", () => {
    const f = fake(done(["PET-1", "PET-2"]));
    expect(fileThroughDesk(result, f.desk, "pedro", new Date(0))).toMatchObject({ done: true, change: "CHG-0042", keys: ["PET-1", "PET-2"] });
    const args = f.ran.at(-1)!;
    expect(args).toContain("--pet=PET-2");
    expect(args).toContain("--title=GPU draft: t x");
    expect(args).toContain("--idea-by=pedro");
    const rollback = args.find((a) => a.startsWith("--rollback="))!;
    expect(rollback.length).toBeLessThanOrEqual("--rollback=".length + 300);
    expect(rollback).not.toContain("\n");
  });

  test("a rerun finds the change and mints no second one", () => {
    const f = fake({ ...done(["PET-1", "PET-2"]), "changes/CHG-0042.json": JSON.stringify({ id: "CHG-0042", status: "closed", pets: ["PET-1", "PET-2"] }) });
    expect(fileThroughDesk(result, f.desk, "claude", new Date(0))).toMatchObject({ done: true, change: "CHG-0042" });
    expect(f.did()).not.toContain("new");
  });

  test("stops on unpushed work, a done intent with no key, and a change that holds only some items", () => {
    expect(() => fileThroughDesk(result, fake({}, "abc123").desk, "claude", new Date(0))).toThrow("origin/main lacks");
    expect(() => fileThroughDesk(result, fake(done(["?", "?"])).desk, "claude", new Date(0))).toThrow("no item key");
    const part = { ...done(["PET-1", "PET-2"]), "changes/CHG-0001.json": JSON.stringify({ id: "CHG-0001", pets: ["PET-1"] }) };
    expect(() => fileThroughDesk(result, fake(part).desk, "claude", new Date(0))).toThrow("only PET-1");
  });

  test("a refused or half-queued batch stops", () => {
    expect(() => fileThroughDesk(result, fake({ [`queue/failed/${ids[0]}.json`]: "{}" }).desk, "claude", new Date(0))).toThrow("refused");
    expect(() => fileThroughDesk(result, fake(done(["PET-1"])).desk, "claude", new Date(0))).toThrow("by hand");
  });
});
