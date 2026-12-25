/**
 * The filer (PET-1271): turns a fact-checked proposal into petedio-pm `create` intents. It never calls Plane
 * and never commits: `bun run file-proposal -- proposal.json | python3 scripts/queue.py add -` in a
 * petedio-pm clone does that. New items land in Backlog, where Pedro promotes them. The draft is model
 * output, so every string is escaped before it becomes HTML.
 */
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import type { Result } from "./check";
import { cloneDesk, fileThroughDesk } from "./desk";
import { SECRETS } from "./secrets";

export interface Intent {
  id: string;
  op: "create";
  project: "PET";
  name: string;
  requested_by: string;
  created: string;
  fields: { description_html: string; parent?: string };
}

/** A model can return any number of tickets. More than this is a bad draft, not a bigger plan. */
export const MAX_ITEMS = 6;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\\/g, "&#92;");
const line = (s: string, max: number) => s.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, max);

export function toIntents(r: Result, now: Date): Intent[] {
  if (!r.items.length) throw new Error("no ticket passed the fact check, so there is nothing to file");
  if (r.items.length > MAX_ITEMS) throw new Error(`${r.items.length} tickets passed; file at most ${MAX_ITEMS}`);
  const claims = (ns: number[]) =>
    `<ul>${ns.map((n) => r.verdicts[n - 1]!.claim).map((c) => `<li>${esc(c.text)} <code>${esc(c.quote)}</code></li>`).join("")}</ul>`;
  // Raw strings, not JSON: escaping would hide a quoted value from the patterns.
  const unmet = (r.needs ?? []).filter((n) => !n.met).map((n) => n.result);
  const texts = [...unmet, r.draft.title, r.draft.summary, r.draft.risk, r.draft.rollback, ...r.items.flatMap((i) => [i.name, i.body]), ...r.verdicts.flatMap((v) => [v.claim.text, v.claim.quote])];
  if (texts.some((t) => SECRETS.some((p) => p.test(t)))) throw new Error("the proposal holds text shaped like a secret, so nothing is filed");
  // The same proposal gives the same ids, and the desk refuses a reused id, so a rerun cannot file twice.
  const run = createHash("sha256").update(JSON.stringify([r.draft.title, r.items])).digest("hex").slice(0, 10);
  const make = (n: number, name: string, html: string, parent?: string): Intent => ({
    id: `gpu-proposal-${run}-${n}`,
    op: "create",
    project: "PET",
    name,
    requested_by: "GPU proposal pipeline",
    created: now.toISOString().replace(/\.\d+Z$/, "Z"),
    fields: { description_html: html, ...(parent ? { parent: `intent:${parent}` } : {}) },
  });
  const note = "<p><b>Drafted by the lab GPUs.</b> The quoted claims passed the fact check. The rest of the text is unchecked.</p>";
  const epic = make(
    0,
    line(`Epic: GPU draft: ${r.draft.title}`, 200),
    `${note}<p>${esc(r.draft.summary)}</p><p>Risk: ${esc(r.draft.risk)}</p><p>Rollback: ${esc(r.draft.rollback)}</p>` +
      `<p>Tickets:</p><ul>${r.items.map((i) => `<li>${esc(i.name)}</li>`).join("")}</ul>` +
      (unmet.length ? `<p><b>No ticket does this yet:</b></p><ul>${unmet.map((u) => `<li>${esc(u)}</li>`).join("")}</ul>` : ""),
  );
  // The desk drains in file-name order within one timestamp, so the epic (-0) exists before its items.
  return [epic, ...r.items.map((i, n) => make(n + 1, line(`GPU draft: ${i.name}`, 200), `${note}<p>${esc(i.body)}</p><p>Based on:</p>${claims(i.claims)}`, epic.id))];
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { desk: { type: "string" }, "idea-by": { type: "string", default: "claude" } } });
  const path = positionals[0];
  const ideaBy = values["idea-by"];
  if (!path || (ideaBy !== "pedro" && ideaBy !== "claude")) {
    console.error("file-proposal: proposal.json [--desk <petedio-pm clone>] [--idea-by pedro|claude]");
    process.exit(2);
  }
  const result = (await Bun.file(path).json()) as Result;
  if (values.desk) {
    const filed = fileThroughDesk(result, cloneDesk(values.desk), ideaBy, new Date());
    console.log(`file-proposal: ${filed.say}`);
    // 3 means "run me again": the drain has not finished.
    process.exit(filed.done ? 0 : 3);
  }
  const intents = toIntents(result, new Date());
  console.error(`file-proposal: built ${intents.length} create intents; nothing is queued until queue.py adds them`);
  console.log(JSON.stringify(intents, null, 2));
}
