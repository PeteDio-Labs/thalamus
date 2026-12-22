/**
 * The filer (PET-1271): turns a fact-checked proposal into petedio-pm `create` intents. It never calls Plane
 * and never commits: `bun run file-proposal -- proposal.json | python3 scripts/queue.py add -` in a
 * petedio-pm clone does that. New items land in Backlog, where Pedro promotes them. The draft is model
 * output, so every string is escaped before it becomes HTML.
 */
import { createHash } from "node:crypto";
import type { Result } from "./check";

export interface Intent {
  id: string;
  op: "create";
  project: "PET";
  name: string;
  requested_by: string;
  created: string;
  fields: { description_html: string };
}

/** A model can return any number of tickets. More than this is a bad draft, not a bigger plan. */
export const MAX_ITEMS = 6;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\\/g, "&#92;");
const line = (s: string, max: number) => s.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, max);

/**
 * Quotes come from notes and live reads, and intents land in git. Anything shaped like a secret stops the run.
 * Ported from `SECRET_PATTERNS` in petedio-pm's `plane_desk.py`, plus quoted JSON keys and URL passwords.
 */
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bhv[sbr]\.[A-Za-z0-9_-]{16,}/,
  /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /(token|secret|password|passwd|api[_-]?key|_key|-key|authorization)(_id)?["']?\s*[:=]\s*["']?[^\s<>"'&]{6,}/i,
  /\btoken\b[^\n]{0,60}?(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20}(?![A-Za-z0-9_-])/i,
  /:\/\/[^\s/:@]*:[^\s/@]+@/,
  /TOKENS\s*=\s*["']?[A-Za-z0-9_-]+[:=][^\s,]{12,}/, // a name=token or name:token list
  /\bplane_api_[A-Za-z0-9]{16,}/,
  /\b[MNO][A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/, // Discord bot token
  /<ApiKey>[^<]{8,}<\/ApiKey>/i,
  /![A-Za-z0-9_-]+=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, // Proxmox API token
  /\b[A-Fa-f0-9]{41,}\b/,
  /(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[0-9])\b[A-Za-z0-9+/_-]{40,}/,
];

export function toIntents(r: Result, now: Date): Intent[] {
  if (!r.passed || !r.items.length) throw new Error("no ticket passed the fact check, so there is nothing to file");
  if (r.items.length > MAX_ITEMS) throw new Error(`${r.items.length} tickets passed; file at most ${MAX_ITEMS}`);
  const claims = (ns: number[]) =>
    `<ul>${ns.map((n) => r.verdicts[n - 1]!.claim).map((c) => `<li>${esc(c.text)} <code>${esc(c.quote)}</code></li>`).join("")}</ul>`;
  // Raw strings, not JSON: escaping would hide a quoted value from the patterns.
  const texts = [r.draft.title, r.draft.summary, r.draft.risk, r.draft.rollback, ...r.items.flatMap((i) => [i.name, i.body]), ...r.verdicts.flatMap((v) => [v.claim.text, v.claim.quote])];
  if (texts.some((t) => SECRETS.some((p) => p.test(t)))) throw new Error("the proposal holds text shaped like a secret, so nothing is filed");
  // The same proposal gives the same ids, and the desk refuses a reused id, so a rerun cannot file twice.
  const run = createHash("sha256").update(JSON.stringify([r.draft.title, r.items])).digest("hex").slice(0, 10);
  const make = (n: number, name: string, html: string): Intent => ({
    id: `gpu-proposal-${run}-${n}`,
    op: "create",
    project: "PET",
    name,
    requested_by: "GPU proposal pipeline",
    created: now.toISOString().replace(/\.\d+Z$/, "Z"),
    fields: { description_html: html },
  });
  const note = "<p><b>Drafted by the lab GPUs.</b> The quoted claims passed the fact check. The rest of the text is unchecked.</p>";
  const epic = make(
    0,
    line(`Epic: GPU draft: ${r.draft.title}`, 200),
    `${note}<p>${esc(r.draft.summary)}</p><p>Risk: ${esc(r.draft.risk)}</p><p>Rollback: ${esc(r.draft.rollback)}</p>` +
      `<p>Tickets:</p><ul>${r.items.map((i) => `<li>${esc(i.name)}</li>`).join("")}</ul>`,
  );
  return [epic, ...r.items.map((i, n) => make(n + 1, line(`GPU draft: ${i.name}`, 200), `${note}<p>${esc(i.body)}</p><p>Based on:</p>${claims(i.claims)}`))];
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) {
    console.error("file-proposal: give the path of proposal.json");
    process.exit(2);
  }
  const intents = toIntents((await Bun.file(path).json()) as Result, new Date());
  console.error(`file-proposal: built ${intents.length} create intents; nothing is queued until queue.py adds them`);
  console.log(JSON.stringify(intents, null, 2));
}
