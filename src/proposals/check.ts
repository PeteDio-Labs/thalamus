/**
 * The fact check (PET-1268). One GPU drafts claims from a pack (machine.ts runs the steps). Every claim names
 * a chunk and quotes it. Code proves the quote is in that chunk, then a different GPU judges whether the quote supports
 * the claim. Anything that cannot be proven fails: a judge error or an unreadable reply is a failed claim.
 */
import type { Chunk } from "./pack";
import { STEP } from "./skills";

export interface Claim {
  text: string;
  chunk: string;
  quote: string;
}

export interface Item {
  name: string;
  body: string;
  /** Numbers of the claims this ticket rests on, starting at 1. */
  claims: number[];
}

export interface Draft {
  title: string;
  summary: string;
  claims: Claim[];
  risk: string;
  rollback: string;
  items: Item[];
}

export interface Ask {
  (req: { lane: string; system: string; prompt: string; jsonSchema: Record<string, unknown>; numCtx: number; maxTokens: number; priority: number; timeoutMs?: number }): Promise<{ text: string; model: string }>;
}

const str = { type: "string" };
export const DRAFT_SCHEMA = {
  type: "object",
  required: ["title", "summary", "claims", "risk", "rollback"],
  properties: {
    title: str,
    summary: str,
    risk: str,
    rollback: str,
    claims: { type: "array", items: { type: "object", required: ["text", "chunk", "quote"], properties: { text: str, chunk: str, quote: str } } },
  },
};
export const JUDGE_SCHEMA = { type: "object", required: ["supported", "why"], properties: { supported: { type: "boolean" }, why: str } };

/** A shorter quote than this proves nothing: a lone word is in almost any chunk. */
export const MIN_QUOTE = 20;

/**
 * 8K keeps the laptop on its short-prompt model under Cortex (see src/cortex/cortex.ts `needFor`), and a full
 * pack is about 4K tokens. A draft cut off at the token cap is not JSON: the first live run died that way at
 * 1500 (PET-1268). 2048 is the most `/v1/ask` takes. That many tokens can outlast the 60 s model deadline.
 */
export const DRAFT_LIMITS = { numCtx: 8192, maxTokens: 2048, priority: 5, timeoutMs: 180_000 };
const JUDGE_LIMITS = { numCtx: 4096, maxTokens: 200, priority: 5 };

export function draftPrompt(goal: string, chunks: Chunk[], asked: string): string {
  const sources = chunks.map((c) => `<source id="${c.id}" from="${c.ref}">\n${c.text}\n</source>`).join("\n");
  return `${sources}\n\nGoal: ${goal}\n\nRequired results:\n${asked}\n\nWrite the facts as JSON.`;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Each claim is one judge call, so a runaway draft would hold a lane for minutes. */
export const MAX_CLAIMS = 12;

export function parseDraft(text: string): Draft {
  const d = parse(text) as Partial<Draft> | null;
  const strings = d && (["title", "summary", "risk", "rollback"] as const).every((k) => typeof d[k] === "string");
  const claims = d && Array.isArray(d.claims) && d.claims.every((c) => typeof c?.text === "string" && typeof c.chunk === "string" && typeof c.quote === "string");
  if (!strings || !claims) throw new Error("the draft is not a proposal in the expected shape");
  if (d.claims!.length > MAX_CLAIMS) throw new Error("the draft has more claims than the check will judge");
  // The machine writes the tickets, one for each thing the goal asks. The draft never does.
  return { ...(d as Draft), items: [] };
}

/** The facts step: one draft of claims from the pack, by the drafting lane. */
export async function readDraft(chunks: Chunk[], goal: string, asked: string, lane: string, ask: Ask): Promise<{ draft: Draft; model: string }> {
  if (!chunks.length) throw new Error("the pack is empty, so there is nothing to draft from");
  const reply = await ask({ lane, system: STEP.facts, prompt: draftPrompt(goal, chunks, asked), jsonSchema: draftSchema(chunks), ...DRAFT_LIMITS });
  return { draft: parseDraft(reply.text), model: reply.model };
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** A claim that guesses. The judge passed one on the first real run, so code refuses it. A capital "May" is a month. */
const HEDGE = /\b(may|[Mm]ight|[Cc]ould|[Ll]ikely|[Pp]ossibly|[Pp]robably|[Aa]ppears to|[Ss]eems to)\b/g;

/** The first hedge in the claim that the quote does not use as a whole word, in any case. */
function addedHedge(claim: string, quote: string): string | undefined {
  return [...claim.matchAll(HEDGE)].map((m) => m[0]).find((h) => !new RegExp(`\\b${h}\\b`, "i").test(quote));
}

/** The check that needs no model. Returns the failure, or null when the quote is really there. */
export function quoteProblem(claim: Claim, chunks: Chunk[]): string | null {
  const c = chunks.find((x) => x.id === claim.chunk);
  if (!c) return "cites a source that is not in the pack";
  const q = squash(claim.quote);
  const hedge = addedHedge(claim.text, q);
  if (hedge) return `the claim guesses ("${hedge}") where its quote does not`;
  if (q.length < MIN_QUOTE) return "quote is too short to prove anything";
  return squash(c.text).includes(q) ? null : "quote is not in the source";
}

/** The model may name only a source that is in this pack. The first runs cited "1" to "6" (PET-1268). */
export function draftSchema(chunks: Chunk[]) {
  const s = structuredClone(DRAFT_SCHEMA);
  Object.assign(s.properties.claims.items.properties, { chunk: { type: "string", enum: chunks.map((c) => c.id) } });
  return s;
}

/**
 * A small model copies a quote right and still names the wrong source. Point the claim at the source that
 * holds its quote. This proves nothing by itself: the quote check and the judge both read the named source.
 */
export function cite(claim: Claim, chunks: Chunk[]): Claim {
  const q = squash(claim.quote);
  const holds = (c: Chunk) => squash(c.text).includes(q);
  if (q.length < MIN_QUOTE || chunks.some((c) => c.id === claim.chunk && holds(c))) return claim;
  const found = chunks.find(holds);
  return found ? { ...claim, chunk: found.id } : claim;
}

export interface Verdict {
  claim: Claim;
  passed: boolean;
  why: string;
}

/** One yes or no question for the check lane. Fails closed, and refuses the model that wrote the draft. */
export async function ruling(system: string, prompt: string, lane: string, drafter: string, ask: Ask): Promise<{ passed: boolean; why: string }> {
  try {
    const reply = await ask({ lane, system, prompt, jsonSchema: JUDGE_SCHEMA, ...JUDGE_LIMITS });
    if (reply.model === drafter) return { passed: false, why: `the judge ran the drafting model ${drafter}` };
    const r = parse(reply.text) as { supported?: unknown; why?: unknown } | null;
    if (typeof r?.supported !== "boolean") return { passed: false, why: "the judge reply was unreadable" };
    return { passed: r.supported, why: typeof r.why === "string" ? r.why : "" };
  } catch (e) {
    return { passed: false, why: `the judge failed: ${e instanceof Error ? e.message.slice(0, 200) : "unknown"}` };
  }
}

export async function judge(claim: Claim, chunks: Chunk[], lane: string, drafter: string, ask: Ask): Promise<Verdict> {
  const problem = quoteProblem(claim, chunks);
  if (problem) return { claim, passed: false, why: problem };
  const chunk = chunks.find((c) => c.id === claim.chunk)!;
  const prompt = `<source from="${chunk.ref}">\n${chunk.text}\n</source>\n\nClaim: ${claim.text}\nQuoted: ${claim.quote}`;
  return { claim, ...(await ruling(STEP.judge, prompt, lane, drafter, ask)) };
}

/** A held ticket says why, so a reader does not have to guess from the claim list. */
export type Held = Item & { why: string };

export interface Result {
  /** What the goal asked, and whether a kept ticket meets each one. */
  needs?: Array<{ result: string; met: boolean }>;
  draft: Draft;
  verdicts: Verdict[];
  /** Tickets whose cited claims all passed and whose own text the judge accepted. The others are held back. */
  items: Item[];
  held: Held[];
  passed: boolean;
}
