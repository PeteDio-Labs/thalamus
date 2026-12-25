import { describe, expect, test } from "bun:test";
import type { Result } from "./check";
import { fileThroughDesk, type Desk } from "./desk";
import { toIntents } from "./file";

const claim = { text: "c", chunk: "C1", quote: "q" };
const item = { name: "n", body: "b", claims: [1] };
const result: Result = { draft: { title: "t\nx", summary: "s", risk: "r", rollback: "  undo\n it ".repeat(60), claims: [claim], items: [item] }, verdicts: [{ claim, passed: true, why: "" }], items: [item], held: [], passed: true };
const ids = toIntents(result, new Date(0)).map((i) => i.id);

function fake(files: Record<string, string> = {}, lookup = "none") {
  const ran: string[][] = [];
  const desk: Desk = {
    run(cmd) {
      ran.push(cmd);
      if (cmd[2] === "lookup") return lookup;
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
    expect([r.done, f.did()]).toEqual([false, ["-q", "add"]]);
  });

  test("waits while the drain has not made every item", () => {
    const f = fake({ ...done(["PET-1"]), [`queue/pending/${ids[1]}.json`]: "{}" });
    const r = fileThroughDesk(result, f.desk, "claude", new Date(0));
    expect([r.done, r.say, f.did()]).toEqual([false, "1 of 2 items exist; run again after the drain", ["-q"]]);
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
    const f = fake(done(["PET-1", "PET-2"]), "CHG-0042");
    expect(fileThroughDesk(result, f.desk, "claude", new Date(0))).toMatchObject({ done: true, change: "CHG-0042" });
    expect(f.did()).toEqual(["-q", "lookup"]);
  });

  test("a refused or half-queued batch stops", () => {
    expect(() => fileThroughDesk(result, fake({ [`queue/failed/${ids[0]}.json`]: "{}" }).desk, "claude", new Date(0))).toThrow("refused");
    expect(() => fileThroughDesk(result, fake(done(["PET-1"])).desk, "claude", new Date(0))).toThrow("by hand");
  });
});
