// Per-caller bearer tokens for the service routes (PET-1080). Each caller gets its own token, so a
// leaked token names one caller and the audit record's `caller` is the one the token proves, not a
// string the request chose. LLM_ASK_TOKEN stays as a legacy shared bearer until every caller has moved.
import { createHash, timingSafeEqual } from "node:crypto";

export class CallerTokenError extends Error {}

const CALLER = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MIN_TOKEN = 24;
const sha = (s: string) => createHash("sha256").update(s).digest();

export interface CallerAuth {
  /** The caller each token proves, with the token's digest. */
  entries: Array<{ caller: string; digest: Buffer }>;
  /** Extra audit names a token may claim: name to the caller whose token it is (LLM_CALLER_ALIASES). */
  aliases?: Map<string, string>;
}

/**
 * Parse `name=owner,name2=owner`. One service holds one token but records each of its jobs under the job's
 * own name. A name belongs to one owner, the owner must have a token, and a name that has a token of its
 * own can't be an alias. Anything else throws, so a typo never widens or silently drops a grant.
 */
export function parseCallerAliases(raw: string | undefined, auth: CallerAuth): Map<string, string> {
  const aliases = new Map<string, string>();
  const text = raw?.trim();
  if (!text) return aliases;
  const owners = new Set(auth.entries.map((e) => e.caller));
  for (const [n, part] of text.split(",").entries()) {
    const [name = "", owner = "", ...rest] = part.split("=").map((s) => s.trim());
    if (rest.length || !CALLER.test(name) || !CALLER.test(owner)) throw new CallerTokenError(`LLM_CALLER_ALIASES: entry ${n + 1} is not in name=caller form`);
    if (!owners.has(owner)) throw new CallerTokenError(`LLM_CALLER_ALIASES: ${name} points at ${owner}, which has no token`);
    if (owners.has(name)) throw new CallerTokenError(`LLM_CALLER_ALIASES: ${name} has its own token`);
    if (aliases.has(name)) throw new CallerTokenError(`LLM_CALLER_ALIASES: ${name} appears twice`);
    aliases.set(name, owner);
  }
  return aliases;
}

/** True when `name` is the token's own caller or one of its aliases. */
export function mayClaim(auth: CallerAuth | undefined, owner: string, name: string): boolean {
  return name === owner || auth?.aliases?.get(name) === owner;
}

/**
 * Parse `caller=token,caller2=token2`. A bad entry, a short token or a duplicate throws, because a
 * guard that skips a malformed entry would leave that caller on the legacy path without anyone noticing.
 * An unset or blank value is no per-caller tokens.
 */
export function parseCallerTokens(raw: string | undefined): CallerAuth {
  const entries: CallerAuth["entries"] = [];
  const text = raw?.trim();
  if (!text) return { entries };
  const seenCallers = new Set<string>();
  const seenDigests = new Set<string>();
  for (const [n, part] of text.split(",").entries()) {
    const i = part.indexOf("=");
    // Name nothing from an entry that has no "=": it may be a bare token.
    if (i < 1) throw new CallerTokenError(`LLM_CALLER_TOKENS: entry ${n + 1} is not in caller=token form`);
    const caller = part.slice(0, i).trim();
    const token = part.slice(i + 1).trim();
    if (!CALLER.test(caller)) throw new CallerTokenError(`LLM_CALLER_TOKENS: entry ${n + 1} has a bad caller name`);
    if (token.length < MIN_TOKEN) throw new CallerTokenError(`LLM_CALLER_TOKENS: the token for ${caller} is under ${MIN_TOKEN} characters`);
    const digest = sha(token);
    if (seenCallers.has(caller)) throw new CallerTokenError(`LLM_CALLER_TOKENS: ${caller} appears twice`);
    if (seenDigests.has(digest.toString("hex"))) throw new CallerTokenError(`LLM_CALLER_TOKENS: ${caller} shares a token with another caller`);
    seenCallers.add(caller);
    seenDigests.add(digest.toString("hex"));
    entries.push({ caller, digest });
  }
  return { entries };
}

export type Identity = { kind: "caller"; caller: string } | { kind: "legacy" };

/**
 * Who sent the request. Every entry is compared, with no early exit, so timing does not reveal which
 * caller matched. Returns null for no bearer or an unknown one.
 */
export function identify(req: Request, auth: CallerAuth | undefined, legacyToken: string): Identity | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const got = m[1] as string;
  const d = sha(got);
  let found: string | null = null;
  for (const e of auth?.entries ?? []) if (timingSafeEqual(d, e.digest) && found === null) found = e.caller;
  if (found !== null) return { kind: "caller", caller: found };
  if (legacyToken && timingSafeEqual(d, sha(legacyToken))) return { kind: "legacy" };
  return null;
}
