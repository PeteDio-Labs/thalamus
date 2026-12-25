/**
 * The second half of the filer (PET-1271): queue the intents in a petedio-pm clone, and once the drain has
 * made the items, open their CHG. Item keys exist only after the drain, so run it, wait, and run it again.
 * It never calls Plane and never waits: each run does what it can and says what is left.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "./check";
import { toIntents, type Intent } from "./file";

export interface Desk {
  /** Runs a command in the clone. Throws when it exits non-zero. */
  run(cmd: string[], input?: string): string;
  /** The text of a file in the clone, or null. */
  read(path: string): string | null;
}

export const cloneDesk = (dir: string): Desk => ({
  run(cmd, input) {
    const p = Bun.spawnSync(cmd, { cwd: dir, stdin: input === undefined ? "ignore" : Buffer.from(input) });
    if (p.exitCode !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed: ${p.stderr.toString().trim().slice(-300)}`);
    return p.stdout.toString().trim();
  },
  read: (path) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null),
});

export type Filed = { done: false; say: string } | { done: true; say: string; change: string; keys: string[] };

const key = (text: string) => /^(?:already )?created (PET-\d+)$/.exec(String((JSON.parse(text) as { result?: unknown }).result ?? ""))?.[1];

export function fileThroughDesk(r: Result, desk: Desk, ideaBy: "pedro" | "claude", now: Date): Filed {
  const intents = toIntents(r, now);
  desk.run(["git", "pull", "-q", "--ff-only"]);
  // A push that failed leaves a local commit. Reading it would report work the desk never got.
  if (desk.run(["git", "status", "--porcelain"]) || desk.run(["git", "rev-list", "@{upstream}..HEAD"])) throw new Error("the clone holds work that origin/main lacks; push or reset it, then run again");
  const at = (i: Intent, sub: string) => desk.read(`queue/${sub}/${i.id}.json`);

  const failed = intents.filter((i) => at(i, "failed") !== null);
  if (failed.length) throw new Error(`the desk refused ${failed.map((i) => i.id).join(", ")}; read the error in queue/failed/ before you file again`);

  const fresh = intents.filter((i) => at(i, "done") === null && at(i, "pending") === null);
  if (fresh.length) {
    // A child that names a parent intent has to reach the desk with it, so queue all or none.
    if (fresh.length !== intents.length) throw new Error(`${intents.length - fresh.length} of ${intents.length} intents are already at the desk and the rest are not; queue the rest by hand`);
    desk.run(["python3", "scripts/queue.py", "add", "-"], JSON.stringify(intents));
    return { done: false, say: `queued ${intents.length} create intents; run again after the drain to open the change` };
  }

  const made: string[] = [];
  for (const i of intents) {
    const text = at(i, "done");
    if (text === null) continue;
    const k = key(text);
    // The drain is finished with it, so another run would wait forever.
    if (!k) throw new Error(`queue/done/${i.id}.json names no item key; find the item, then open the change by hand`);
    made.push(k);
  }
  if (made.length !== intents.length) return { done: false, say: `${made.length} of ${intents.length} items exist; run again after the drain` };

  // Closed changes count too, or a rerun after the close would open a second one for finished items.
  for (const path of desk.run(["git", "ls-files", "changes/CHG-*.json"]).split("\n")) {
    const c = JSON.parse(desk.read(path) ?? "{}") as { id?: string; pets?: string[] };
    const has = made.filter((k) => c.pets?.includes(k));
    if (!has.length) continue;
    if (has.length !== made.length) throw new Error(`${c.id} holds only ${has.join(", ")} of ${made.join(", ")}; fix the change by hand`);
    return { done: true, say: `${c.id} already holds these items`, change: c.id!, keys: made };
  }

  // Model text: one line, within the registry's limits, and marked as unchecked.
  const rollback = `Unchecked GPU draft: ${r.draft.rollback.replace(/[\p{Cc}\s]+/gu, " ").trim() || "none written"}`.slice(0, 300);
  const out = desk.run([
    "python3", "scripts/change.py", "new",
    `--title=GPU draft: ${r.draft.title.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 150)}`,
    ...made.map((k) => `--pet=${k}`),
    `--idea-by=${ideaBy}`,
    `--rollback=${rollback}`,
  ]);
  const change = /minted (CHG-\d{4})/.exec(out)?.[1];
  if (!change) throw new Error(`change.py did not say what it minted: ${out.slice(-200)}`);
  return { done: true, say: `opened ${change} with ${made.join(", ")}`, change, keys: made };
}
