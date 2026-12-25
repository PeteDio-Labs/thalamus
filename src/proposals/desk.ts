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

  const keys = intents.map((i) => {
    const text = at(i, "done");
    return text === null ? undefined : key(text);
  });
  const made = keys.filter((k): k is string => k !== undefined);
  if (made.length !== intents.length) return { done: false, say: `${made.length} of ${intents.length} items exist; run again after the drain` };

  const held = desk.run(["python3", "scripts/change.py", "lookup", made[0]!]);
  if (/^CHG-\d{4}$/.test(held)) return { done: true, say: `${held} already holds these items`, change: held, keys: made };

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
