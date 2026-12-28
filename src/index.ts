import { createApp, keyVersion } from "./app";
import { CallerTokenError, parseCallerAliases, parseCallerTokens } from "./callers";
import { createJwksFetcher, createVerifier } from "./auth";
import { ConfigError, loadConfig } from "./config";
import { IDLE_TIMEOUT_SECONDS, withIdleLift } from "./serve-options";
import { getLlm } from "./llm/runtime";
import { laneFetch, parseLaneAuth } from "./llm/laneAuth";
import { SharedUse } from "./sharedUse";
import { Metrics, createMetricsApp } from "./metrics";
import { DoorConfigError, loadDoors } from "./doors";
import { createProposalRoute, loadProposals } from "./proposals/route";
import { retryUntil } from "./startup";

try {
  const config = loadConfig();
  const verifier = createVerifier({
    teamDomain: config.teamDomain,
    aud: config.accessAud,
    fetchJwks: createJwksFetcher(config.teamDomain),
  });
  // Installed on the global fetch before any lane exists, so no call site can be missed (PET-965).
  const laneAuth = parseLaneAuth(process.env.LLM_LANE_AUTH);
  if (laneAuth.size) {
    globalThis.fetch = laneFetch(laneAuth, globalThis.fetch);
    console.log(`lane auth: a bearer for ${[...laneAuth.keys()].join(", ")}`);
  }
  const { gateway, later, tracker, links, pool, batcher, cortex, coderAuth, capUsd, emitter, start } = await getLlm();
  // Read this month's hosted spend back from Loki before serving, so a restart does not reset the cap.
  // Every retry reads up to the same moment, so a call this process records is never added twice.
  const startedAt = new Date();
  const restore = async () => {
    const r = await tracker.restoreSpend(startedAt);
    console.log(`spend restore: ${r.ok ? `read ${r.examined} records, restored $${r.restoredUsd.toFixed(4)}` : `failed (${r.error}); the cap may undercount this month`}`);
    // A truncated read has already added what it read, so reading again would count it twice.
    // With no Loki URL, a retry cannot help either.
    return r.ok || r.examined > 0 || r.error === 'no Loki URL';
  };
  if (!(await restore())) void Bun.sleep(2000).then(() => retryUntil(restore, { maxTries: 60 }));
  const callers = parseCallerTokens(process.env.LLM_CALLER_TOKENS);
  callers.aliases = parseCallerAliases(process.env.LLM_CALLER_ALIASES, callers);
  console.log(`caller tokens: ${callers.entries.length} per-caller (${callers.entries.map((e) => e.caller).join(", ") || "none"}); ${callers.aliases.size} aliases; legacy LLM_ASK_TOKEN ${process.env.LLM_ASK_TOKEN ? "set" : "unset"}`);
  const sharedUse = new SharedUse();
  const llm = {
    gateway,
    tracker,
    askToken: process.env.LLM_ASK_TOKEN ?? "",
    callers,
    sharedUse,
    batcher,
    capUsd,
    links: () => links.last,
    cortex,
    later,
    coderAuth,
  };
  if (!llm.askToken && callers.entries.length === 0) console.warn("No LLM_CALLER_TOKENS and no LLM_ASK_TOKEN: POST /v1/ask and /v1/chat refuse every request");
  const doors = loadDoors();
  const proposalConfig = loadProposals(process.env);
  const proposals = proposalConfig ? createProposalRoute(proposalConfig, gateway) : undefined;
  console.log(`proposal route: ${proposals ? "on" : "off (LLM_PROPOSAL_TOKENS is unset)"}`);
  const ollamaUrl = (process.env.LLM_OLLAMA_URL || "http://192.168.50.246:11434").replace(/\/$/, "");
  const checks = {
    ollama: async () => (await fetch(`${ollamaUrl}/api/version`, { signal: AbortSignal.timeout(2500) })).ok,
  };
  // Loopback by default: the callers (pete-bot, lab-agent) run on the same host. LLM_BIND opens it to another address.
  Bun.serve({ hostname: process.env.LLM_BIND || "127.0.0.1", port: config.port, idleTimeout: IDLE_TIMEOUT_SECONDS, fetch: withIdleLift(createApp({ verifier, llm, checks, doors, proposals, info: { ask_token_version: keyVersion(process.env.LLM_ASK_TOKEN_VERSION) }, emitterStats: emitter ? () => emitter.stats() : undefined })) });
  start();
  // Metrics (PET-1079) get their own listener, so the API stays on loopback while Prometheus on 240 scrapes
  // this one. It carries counts, lane names and caller names, no text and no credential. Off until a port is set.
  const metricsPort = process.env.LLM_METRICS_PORT?.trim();
  if (metricsPort) {
    if (!/^\d+$/.test(metricsPort) || Number(metricsPort) < 1 || Number(metricsPort) > 65535 || Number(metricsPort) === config.port) throw new ConfigError(`LLM_METRICS_PORT must be 1-65535 and differ from PORT, got "${metricsPort.slice(0, 20)}"`);
    // A bind failure must not take the API listener down with it: log it, and the scrape reads as down until a
    // retry binds. At boot the address can arrive after the service starts.
    const metrics = new Metrics({ tracker, gateway, capUsd, pool, cortex, links: () => links.last, ollamaUrl, sharedUse });
    const hostname = process.env.LLM_METRICS_BIND || "127.0.0.1";
    void retryUntil(() => {
      try {
        Bun.serve({ hostname, port: Number(metricsPort), idleTimeout: IDLE_TIMEOUT_SECONDS, fetch: createMetricsApp(metrics) });
        console.log(`metrics on ${hostname}:${metricsPort}`);
        return true;
      } catch (e) {
        console.error(`metrics listener failed to start: ${e instanceof Error ? e.message : String(e)}; retrying`);
        return false;
      }
    });
  }
  console.log(emitter ? `kafka emitter: on, topic ${emitter.stats().topic}` : "kafka emitter: off (KAFKA_BROKERS is unset)");
  console.log(`listening on :${config.port}`);
} catch (e) {
  if (!(e instanceof ConfigError) && !(e instanceof CallerTokenError) && !(e instanceof DoorConfigError)) throw e;
  // Exit 2 is the contract the CI smoke test checks: no config, no service.
  console.error(`config error: ${e.message}`);
  process.exit(2);
}
