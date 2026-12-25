/**
 * The planning state machine (CHG-0031). Code walks fixed steps and checks between them:
 *
 *   frame (what does the goal ask) -> gather (a search per ask) -> facts (drafted, then checked)
 *     -> one ticket per ask -> gate (code, then the other GPU) -> rewrite once -> kept or held
 *
 * The models never pick the next step and never judge whether the goal is covered: a small model could not
 * do that reliably. Code writes one ticket per ask, so an ask is either met by a kept ticket or named as not.
 * Each step loads its prompt from a skill file (skills/).
 */
import { cite, judge, readDraft, ruling, type Ask, type Claim, type Held, type Item, type Result, type Verdict } from "./check";
import { mainDoc, pack, type Chunk, type Source } from "./pack";
import { STEP, topics } from "./skills";

export interface Need {
  /** What must be true when the work is done. */
  result: string;
  /** One word from the goal. A ticket for this need has to name it. */
  subject: string;
  kind: "change" | "check";
}

export interface Ticket {
  name: string;
  body: string;
  reads: string;
  fails_when: string;
  claims: number[];
}

/** Each need costs up to four model calls, so a goal that asks for more is two goals. */
export const MAX_NEEDS = 6;
export const MAX_REWRITES = 1;
/** A whole run. The n8n request gives up at 300 s, and a run that goes on holds both GPUs. */
export const RUN_MS = 280_000;

/** The same limits as the claim draft, for the two smaller drafting steps (PET-1268). */
const SHORT = { numCtx: 8192, maxTokens: 500, priority: 5, timeoutMs: 180_000 };

/**
 * A goal that asks for a check gets one for each thing it changes. Code adds any the model left out: the same
 * goal gave four asks on one run and two on the next.
 */
export function withChecks(goal: string, needs: Need[]): Need[] {
  if (!/\bcheck/i.test(goal)) return needs;
  const checked = (n: Need) => needs.some((c) => c.kind === "check" && names(c.subject, n.subject));
  const added = needs.filter((n) => n.kind === "change" && !checked(n)).map((n) => ({ result: `a check that fails loudly when this is not true: ${n.result}`, subject: n.subject, kind: "check" as const }));
  return [...needs, ...added];
}

const str = { type: "string" };
const NEEDS_SCHEMA = {
  type: "object",
  required: ["needs"],
  properties: { needs: { type: "array", items: { type: "object", required: ["result", "kind", "subject"], properties: { result: str, kind: { type: "string", enum: ["change", "check"] }, subject: str } } } },
};
const TICKET_SCHEMA = {
  type: "object",
  required: ["name", "body", "reads", "fails_when", "claims"],
  properties: { name: str, body: str, reads: str, fails_when: str, claims: { type: "array", items: { type: "integer" } } },
};

function json(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function readNeeds(text: string, goal = ""): Need[] {
  let needs = json(text)?.needs as Need[];
  const ok = Array.isArray(needs) && needs.every((n: Need) => typeof n?.result === "string" && typeof n.subject === "string" && (n.kind === "change" || n.kind === "check"));
  if (!ok || !needs.length) throw new Error("the goal could not be split into the things it asks for");
  // A subject the goal never says would let the gate match on any word the model liked.
  if (goal && !needs.every((n) => names(goal, n.subject))) throw new Error("the goal could not be split into the things it asks for");
  needs = withChecks(goal, needs);
  const count = needs.length;
  if (count > MAX_NEEDS) throw new Error(`the goal asks for ${count} things; split it into goals of at most ${MAX_NEEDS}`);
  return needs;
}

function readTicket(text: string): Ticket | null {
  const t = json(text) as Partial<Ticket> | null;
  const ok = t && (["name", "body", "reads", "fails_when"] as const).every((k) => typeof t[k] === "string") && Array.isArray(t.claims);
  return ok ? (t as Ticket) : null;
}

/** Takes the first hit of every search, then the second, so each ask gets a place in a small pack. */
export function interleave(lists: Source[][]): Source[] {
  const seen = new Set<string>();
  const out: Source[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) {
    for (const s of lists.flatMap((l) => l.slice(i, i + 1))) {
      if (!seen.has(s.ref)) out.push(s);
      seen.add(s.ref);
    }
  }
  return out;
}

const FILLER = new Set(["a", "an", "and", "the", "of", "on", "to", "in", "it", "is", "be", "its", "for", "with", "that", "check"]);
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !FILLER.has(w));
/** Whole words only, so "api" is not found in "rapid". A hyphen or an underscore ends a word. */
const names = (text: string, subject: string) => {
  const have = new Set(words(text));
  return words(subject).some((w) => have.has(w));
};
const namesAll = (text: string, subject: string) => {
  const have = new Set(words(text));
  return words(subject).every((w) => have.has(w));
};

/** A kept change task. */
export interface Kept {
  item: Item;
  subject: string;
}

/**
 * The kept change task that already does this one. A live run kept "start n8n and apply its egress rules at
 * boot" twice, once for each of the two things it covers (PET-1268). It is the same task only when each of the
 * two texts names both things, every word of each, and they share most of the shorter text's words. One shared
 * word ("rules") or one passing mention is not enough, because a wrong match drops real work.
 */
export function covers(t: Ticket, subject: string, kept: Kept[]): Kept | undefined {
  const mine = `${t.name} ${t.body}`;
  const x = new Set(words(mine));
  return kept.find((k) => {
    const theirs = `${k.item.name} ${k.item.body}`;
    if (!namesAll(theirs, subject) || !namesAll(mine, k.subject)) return false;
    const y = new Set(words(theirs));
    // A number the kept task never says is another host or another limit, so another task.
    if ([...x].some((w) => /^\d+$/.test(w) && !y.has(w))) return false;
    // A title whose every word is in the kept title asks for part of it, so fewer shared words are enough.
    const title = words(t.name);
    const theirTitle = new Set(words(k.item.name));
    const within = title.length >= 3 && title[0] === words(k.item.name)[0] && title.every((w) => theirTitle.has(w));
    return [...x].filter((w) => y.has(w)).length >= (within ? 0.5 : 0.65) * Math.min(x.size, y.size);
  });
}

/** The checks that need no model. Returns why the ticket is refused, or null. */
export function refusal(t: Ticket, need: Need, verdicts: Verdict[], known: string, otherReads: string[]): string | null {
  if (!t.claims.length) return "names no claim";
  const bad = t.claims.find((n) => verdicts[n - 1]?.passed !== true);
  if (bad !== undefined) return verdicts[bad - 1] ? `claim ${bad} did not pass` : `cites claim ${bad}, which does not exist`;
  if (need.kind === "check") {
    if (!t.reads.trim() || !t.fails_when.trim()) return "a check must say what it reads and what answer fails it";
    // A command does not spell the thing out ("nft list ruleset" for egress rules), so a failing answer
    // that names all of it counts too. One shared word ("no rules") is not enough.
    if (!names(t.reads, need.subject) && !namesAll(t.fails_when, need.subject)) return `neither what it reads ("${t.reads.slice(0, 80)}") nor its failing answer names "${need.subject}"`;
    if (otherReads.includes(t.reads.trim())) return `reads the same thing as another check`;
  } else {
    if (!names(`${t.name} ${t.body}`, need.subject)) return `does not name "${need.subject}"`;
    if (/^\s*(verify|check|confirm)\b/i.test(t.body)) return "only checks; a change task has to change something";
  }
  // A number of two or more digits (a host, an address, a port) has to come from the claims or the goal.
  const stated = new Set(known.match(/\d+/g));
  const made = `${t.name} ${t.body} ${t.reads} ${t.fails_when}`.match(/\d{2,}/g)?.find((n) => !stated.has(n));
  return made ? `states the number ${made}, which no claim or goal states` : null;
}

export interface Plan extends Result {
  /** `coveredBy` names the kept task that meets this ask, when it got no task of its own. */
  needs: Array<Need & { met: boolean; coveredBy?: string }>;
  sources: Chunk[];
}

export interface Deps {
  ask: Ask;
  /** One search. The machine runs it for the goal and for each thing the goal asks. */
  search: (query: string) => Promise<Source[]>;
  /** Every section of one document, such as `repo:org/x.md`. */
  whole?: (doc: string) => Promise<Source[]>;
  /** Sources the caller read itself. They go in the pack first. */
  extra?: Source[];
  now?: () => number;
}

export async function plan(goal: string, lanes: { draft: string; check: string }, { ask: call, search, whole, extra = [], now = Date.now }: Deps): Promise<Plan> {
  if (lanes.draft === lanes.check) throw new Error("draft and check need different lanes, or a model grades itself");
  const end = now() + RUN_MS;
  const late = () => now() >= end;
  const ask: Ask = async (q) => {
    if (late()) throw new Error("the run passed its time limit");
    return call(q);
  };

  // frame
  const framed = await ask({ lane: lanes.draft, system: STEP.frame, prompt: `Goal: ${goal}`, jsonSchema: NEEDS_SCHEMA, ...SHORT });
  const needs = readNeeds(framed.text, goal);

  // gather
  const lists: Source[][] = [];
  for (const q of [goal, ...needs.map((n) => n.result)]) lists.push(await search(q));
  const doc = whole ? mainDoc(lists) : null;
  const first = doc ? await whole!(doc) : [];
  const taken = new Set(first.map((s) => s.ref));
  const { chunks } = pack([...extra, ...first, ...interleave(lists).filter((s) => !taken.has(s.ref))]);

  // facts
  const asked = needs.map((n) => `- ${n.result}`).join("\n");
  const drafted = await readDraft(chunks, goal, asked, lanes.draft, ask);
  const { draft, model } = drafted;
  draft.claims = draft.claims.map((c: Claim) => cite(c, chunks));
  const verdicts: Verdict[] = [];
  // One at a time: a lane runs one call at once.
  for (const claim of draft.claims) verdicts.push(await judge(claim, chunks, lanes.check, model, ask));
  const facts = verdicts.flatMap((v, i) => (v.passed ? [`${i + 1}. ${v.claim.text}`] : [])).join("\n");

  // one ticket per ask, gated, rewritten once
  const items: Item[] = [];
  const held: Held[] = [];
  const reads: string[] = [];
  const kept: Kept[] = [];
  const coveredBy = new Map<Need, string>();
  const extraSkills = topics(goal);
  for (const need of needs) {
    const system = [STEP.ticket, ...(need.kind === "check" ? [STEP.check] : []), ...extraSkills].join("\n\n");
    const known = `${goal}\n${need.result}\n${facts}`;
    let ticket: Ticket | null = null;
    let twin: Kept | undefined;
    let why: string | null = facts ? "the writer gave no readable ticket" : "no claim passed the fact check";
    for (let attempt = 0; facts && why !== null && attempt <= MAX_REWRITES; attempt++) {
      const again = attempt ? `\n\nA first try was refused: ${why}` : "";
      const reply = await ask({ lane: lanes.draft, system, prompt: `Claims:\n${facts}\n\nGoal: ${goal}\n\nRequired result: ${need.result}${again}`, jsonSchema: TICKET_SCHEMA, ...SHORT });
      ticket = readTicket(reply.text);
      if (!ticket) continue;
      twin = need.kind === "change" ? covers(ticket, need.subject, kept) : undefined;
      if (twin) break;
      why = refusal(ticket, need, verdicts, known, reads);
      if (why !== null) continue;
      const cited = ticket.claims.map((n) => `- ${verdicts[n - 1]!.claim.text}`).join("\n");
      // Unlabelled, a failing answer such as "ActiveState=inactive" read as something seen on the host.
      const design = need.kind === "check"
        ? `\n\nThe check to build (a design, nothing here was observed):\nIt will read: ${ticket.reads}\nIt will call this a failure: ${ticket.fails_when}`
        : `\n${ticket.reads}\n${ticket.fails_when}`;
      const r = await ruling(STEP.review, `Claims:\n${cited}\n\nTask: ${ticket.name}\n${ticket.body}${design}`, lanes.check, reply.model, ask);
      why = r.passed ? null : r.why || "the judge rejected the ticket text";
    }
    // The need is met by the task already kept, so nothing is written twice.
    if (twin) {
      coveredBy.set(need, twin.item.name);
      draft.items.push(twin.item);
      continue;
    }
    const how = ticket?.reads ? `\nReads: ${ticket.reads}. Fails when: ${ticket.fails_when}.` : "";
    const item = { name: ticket?.name ?? need.result, body: `${ticket?.body ?? ""}${how}`, claims: ticket?.claims ?? [] };
    if (why === null) {
      items.push(item);
      if (need.kind === "check") reads.push(ticket!.reads.trim());
      else kept.push({ item, subject: need.subject });
    } else held.push({ ...item, why });
    draft.items.push(item);
  }
  // A judge that was refused for time reads as a failed claim or ticket, so say what happened.
  if (late()) throw new Error("the run passed its time limit");
  const met = needs.map((n, i) => ({ ...n, met: items.includes(draft.items[i]!), ...(coveredBy.has(n) ? { coveredBy: coveredBy.get(n) } : {}) }));
  return { draft, verdicts, items, held, passed: met.every((n) => n.met), needs: met, sources: chunks };
}
