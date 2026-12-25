/**
 * `POST /v1/proposals` (PET-1272): lets n8n start a proposal run and nothing else. Its own tokens
 * (`LLM_PROPOSAL_TOKENS`) open only this route. The body is a goal: a caller cannot name files, queries,
 * lanes or prompts. It files nothing. It returns the checked result, and filing into Backlog stays a
 * separate step (file.ts).
 */
import { createHash } from "node:crypto";
import { identify, parseCallerTokens, type CallerAuth } from "../callers";
import { ConfigError } from "../config";
import type { Gateway } from "../llm/gateway";
import type { Ask } from "./check";
import { plan } from "./machine";
import { recall, RECALL_K, wholeDoc } from "./pack";

export interface ProposalConfig {
  auth: CallerAuth;
  searchUrl: string;
  searchToken: string;
  lanes: { draft: string; check: string };
}

/** Off (null) with no tokens. Tokens with no search settings, or a token that also opens /v1/ask, stop startup. */
export function loadProposals(env: Record<string, string | undefined>): ProposalConfig | null {
  const auth = parseCallerTokens(env.LLM_PROPOSAL_TOKENS);
  if (!auth.entries.length) return null;
  const searchUrl = env.SEARCH_URL?.trim();
  const searchToken = env.SEARCH_TOKEN?.trim();
  if (!searchUrl || !searchToken) throw new ConfigError("LLM_PROPOSAL_TOKENS needs SEARCH_URL and SEARCH_TOKEN");
  const digest = (t: string) => createHash("sha256").update(t).digest("hex");
  const others = [...["LLM_CALLER_TOKENS", "LLM_DOOR_TOKENS", "LLM_CODER_TOKENS"].flatMap((k) => parseCallerTokens(env[k]).entries.map((e) => e.digest.toString("hex"))), ...(env.LLM_ASK_TOKEN ? [digest(env.LLM_ASK_TOKEN)] : [])];
  if (auth.entries.some((e) => others.includes(e.digest.toString("hex")))) throw new ConfigError("a proposal token must not also be an ask token, or open any other route");
  const lanes = { draft: env.LLM_PROPOSAL_DRAFT_LANE || "laptop", check: env.LLM_PROPOSAL_CHECK_LANE || "3060ti" };
  if (lanes.draft === lanes.check) throw new ConfigError("the draft and check lanes must differ");
  return { auth, searchUrl, searchToken, lanes };
}

export function createProposalRoute(cfg: ProposalConfig, gateway: Pick<Gateway, "ask">, f: (url: string, init?: RequestInit) => Promise<Response> = fetch) {
  // A run holds two GPUs for over a minute, so a second request waits outside.
  let busy = false;
  return async function handle(req: Request, liftIdle?: () => void): Promise<Response> {
    const id = identify(req, cfg.auth, "");
    if (id?.kind !== "caller") return Response.json({ error: "unauthorized" }, { status: 401 });
    if (Number(req.headers.get("content-length") ?? 0) > 4096) return Response.json({ error: "body too large" }, { status: 413 });
    const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const goal = b && typeof b.goal === "string" ? b.goal.trim() : "";
    if (!b || Object.keys(b).some((k) => k !== "goal") || goal.length < 10 || goal.length > 500) return Response.json({ error: "body must be {goal}, 10-500 characters" }, { status: 400 });
    if (busy) return Response.json({ error: "a proposal run is already in progress" }, { status: 429 });
    busy = true;
    liftIdle?.(); // only an authorized run that will start gets no idle limit
    const ask: Ask = async (q) => {
      const r = await gateway.ask({ caller: id.caller, provider: "ollama", ...q });
      if (!r.ok) throw new Error(`model call ${r.record.result}: ${r.record.error ?? ""}`.trim());
      return { text: r.text, model: r.record.model };
    };
    try {
      const result = await plan(goal, cfg.lanes, { ask, search: (q) => recall(cfg.searchUrl, cfg.searchToken, q, RECALL_K, f), whole: (d) => wholeDoc(cfg.searchUrl, cfg.searchToken, d, f) });
      console.log(JSON.stringify({ event: "proposal", caller: id.caller, chunks: result.sources.length, claims: result.verdicts.length, passed: result.verdicts.filter((v) => v.passed).length, needs: result.needs.length, items: result.items.length, held: result.held.length }));
      return Response.json(result);
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message.slice(0, 200) : "the run failed" }, { status: 502 });
    } finally {
      busy = false;
    }
  };
}
