import { AuthError, type Verifier } from "./auth";
import { HOSTED } from "./llm/types";
import { DISABLED, type EmitterStats } from "./llm/emitter";
import { JOB_CLASSES } from "./jobs";
import { handleAsk, handleBatch, handleChat, handleCortexStatus, handleRender, handleMode, handleQueue, handleRecord, handleUsage, type Llm } from "./routes";
import { handleCompletions } from "./cortex/openai";
import { handleDoor, type Doors } from "./doors";

/** One check per dependency, for example `{ db: () => repo.ping() }`. A check that throws counts as down. */
export type Checks = Record<string, () => Promise<boolean>>;

const CHECK_TIMEOUT_MS = 3000;

/** The Vault version of a key the service loaded, as a positive integer, or null when the deploy passed none. Never the key. */
export function keyVersion(raw: string | undefined): number | null {
  const v = raw?.trim() ?? "";
  return /^[1-9]\d{0,8}$/.test(v) ? Number(v) : null;
}

export interface Deps {
  verifier: Verifier;
  checks?: Checks;
  /** Extra fields for the health body, such as `{ ask_token_version: 3 }`. They are not dependency flags and never turn `ok` false. */
  info?: Record<string, number | string | null>;
  /** The model gateway. Without it the llm routes answer 404. */
  llm?: Llm;
  /** The embeddings, images and Whisper doors (src/doors). Absent doors answer 404. */
  doors?: Doors;
  /** `POST /v1/proposals` (src/proposals/route.ts). Absent answers 404. */
  proposals?: (req: Request, liftIdle?: () => void) => Promise<Response>;
  /** Used by the coder route to reach a lane. Tests pass a fake. */
  fetchImpl?: typeof fetch;
  /** Coder route timeouts in ms. Tests shorten them. */
  coderIdleMs?: number;
  coderTotalMs?: number;
  /** The Kafka feed's counters, shown on /health. The feed is never a health check: a broker outage drops records and fails no call. */
  emitterStats?: () => EmitterStats;
}

// Fetch handler kept apart from Bun.serve so a test can call it without a socket.
export function createApp({ verifier, checks = {}, info = {}, llm, doors, proposals, fetchImpl, coderIdleMs, coderTotalMs, emitterStats }: Deps) {
  return async function handle(req: Request, liftIdle?: () => void): Promise<Response> {
    const { pathname } = new URL(req.url);

    // /health is open so the deploy and monitors can probe it. /api/health is the same route as the SPA
    // sees it behind a same-origin /api proxy. It reports each dependency as its own flag and answers 503
    // when any is down, so a status-only probe fails too.
    // With no `checks`, it only proves the process is up. Pass one check per dependency, for example a database ping.
    if (pathname === "/health" || pathname === "/api/health") {
      const flags: Record<string, boolean> = {};
      const entries = Object.entries(checks);
      if (entries.some(([name]) => name === "ok")) throw new Error('a health check cannot be named "ok"');
      // In parallel, each with a timeout, so one hung dependency reports down instead of hanging the route.
      await Promise.all(
        entries.map(async ([name, check]) => {
          flags[name] = await Promise.race([
            Promise.resolve().then(check).catch(() => false), // also catches a check that throws before it returns a promise
            new Promise<boolean>((r) => setTimeout(() => r(false), CHECK_TIMEOUT_MS)),
          ]);
        }),
      );
      const ok = Object.values(flags).every(Boolean);
      return Response.json({ ...info, ok, ...flags, emitter: emitterStats?.() ?? DISABLED }, { status: ok ? 200 : 503 });
    }

    // Service callers (pete-bot, the explainer) cannot present an Access JWT, so /v1/ask has its own bearer.
    if (llm && pathname === "/v1/ask" && req.method === "POST") return handleAsk(req, llm);
    if (llm && req.method === "GET" && (pathname === "/v1/queue" || pathname.startsWith("/v1/queue/"))) return handleQueue(req, llm, pathname.slice("/v1/queue/".length) || undefined);

    if (proposals && pathname === "/v1/proposals" && req.method === "POST") return proposals(req, liftIdle);

    if (llm && (pathname === "/v1/batch" || pathname.startsWith("/v1/batch/"))) return handleBatch(req, llm, pathname);

    if (llm && pathname === "/v1/chat" && req.method === "POST") return handleChat(req, llm);

    // The OpenAI-shaped model doors, each with its own per-caller bearer.
    if (llm && doors) {
      const r = await handleDoor(req, pathname, doors, llm.tracker, llm.cortex);
      if (r) return r;
    }

    // A model call that ran elsewhere (Codex on 248) writes its audit record here. Same bearer as /v1/ask.
    if (llm && pathname === "/v1/record" && req.method === "POST") return handleRecord(req, llm);

    if (llm && pathname === "/v1/usage" && req.method === "GET") return handleUsage(req, llm);

    // The coding door (Cortex): OpenAI-shaped, with its own per-caller bearer, for Qwen Code and similar CLIs.
    if (llm?.cortex && llm.coderAuth && pathname === "/v1/chat/completions" && req.method === "POST") return handleCompletions(req, llm.cortex, llm.tracker, llm.coderAuth, fetchImpl, coderIdleMs, coderTotalMs);
    if (llm?.cortex && pathname === "/v1/mode" && req.method === "POST") return handleMode(req, llm);
    if (llm?.cortex && pathname === "/v1/cortex" && req.method === "GET") return handleCortexStatus(req, llm);
    if (llm?.cortex && pathname === "/v1/render" && req.method === "GET") return handleRender(req, llm);

    // Everything else needs a verified Cloudflare Access JWT.
    try {
      const claims = await verifier.verify(req.headers.get("cf-access-jwt-assertion"));
      if (pathname === "/api/me") return Response.json({ email: claims.email ?? null });
      if (llm && pathname === "/api/llm/calls") {
        const limit = Math.min(Math.max(Number(new URL(req.url).searchParams.get("limit")) || 100, 1), 500);
        const calls = llm.tracker.calls(limit);
        return Response.json({ examined: calls.length, calls });
      }
      if (llm?.cortex && pathname === "/api/llm/cortex") return Response.json(llm.cortex.status());
      if (llm && pathname === "/api/llm/jobs") return Response.json({ examined: Object.keys(JOB_CLASSES).length, classes: JOB_CLASSES });
      if (llm && pathname === "/api/llm/usage") {
        const spent = llm.tracker.monthSpend(HOSTED);
        return Response.json({ ...llm.tracker.usage(), capUsd: llm.capUsd, hostedSpendUsd: spent, remainingUsd: Math.max(0, llm.capUsd - spent), queueDepth: llm.gateway.depth(), links: llm.links?.() ?? null });
      }
    } catch (e) {
      if (e instanceof AuthError) return Response.json({ error: e.message }, { status: e.status });
      throw e;
    }
    return new Response("not found", { status: 404 });
  };
}
