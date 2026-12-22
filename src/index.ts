import { createApp, keyVersion } from "./app";
import { CallerTokenError, parseCallerTokens } from "./callers";
import { createJwksFetcher, createVerifier } from "./auth";
import { ConfigError, loadConfig } from "./config";
import { IDLE_TIMEOUT_SECONDS } from "./serve-options";
import { getLlm } from "./llm/runtime";
import { Metrics, createMetricsApp } from "./metrics";
import { DoorConfigError, loadDoors } from "./doors";
import { createProposalRoute, loadProposals } from "./proposals/route";

try {
  const config = loadConfig();
  const verifier = createVerifier({
    teamDomain: config.teamDomain,
    aud: config.accessAud,
    fetchJwks: createJwksFetcher(config.teamDomain),
  });
  const { gateway, tracker, links, pool, batcher, cortex, coderAuth, capUsd, emitter, start } = await getLlm();
  // Read this month's hosted spend back from Loki before serving, so a restart does not reset the cap.
  const restored = await tracker.restoreSpend();
  console.log(`spend restore: ${restored.ok ? `read ${restored.examined} records, restored $${restored.restoredUsd.toFixed(4)}` : `failed (${restored.error}); the cap may undercount this month`}`);
  const callers = parseCallerTokens(process.env.LLM_CALLER_TOKENS);
  console.log(`caller tokens: ${callers.entries.length} per-caller (${callers.entries.map((e) => e.caller).join(", ") || "none"}); legacy LLM_ASK_TOKEN ${process.env.LLM_ASK_TOKEN ? "set" : "unset"}`);
  const llm = {
    gateway,
    tracker,
    askToken: process.env.LLM_ASK_TOKEN ?? "",
    callers,
    batcher,
    capUsd,
    links: () => links.last,
    cortex,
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
  Bun.serve({ hostname: process.env.LLM_BIND || "127.0.0.1", port: config.port, idleTimeout: IDLE_TIMEOUT_SECONDS, fetch: createApp({ verifier, llm, checks, doors, proposals, info: { ask_token_version: keyVersion(process.env.LLM_ASK_TOKEN_VERSION) }, emitterStats: emitter ? () => emitter.stats() : undefined }) });
  start();
  // Metrics (PET-1079) get their own listener, so the API stays on loopback while Prometheus on 240 scrapes
  // this one. It carries counts, lane names and caller names, no text and no credential. Off until a port is set.
  const metricsPort = process.env.LLM_METRICS_PORT?.trim();
  if (metricsPort) {
    if (!/^\d+$/.test(metricsPort) || Number(metricsPort) < 1 || Number(metricsPort) > 65535 || Number(metricsPort) === config.port) throw new ConfigError(`LLM_METRICS_PORT must be 1-65535 and differ from PORT, got "${metricsPort.slice(0, 20)}"`);
    // A bind failure must not take the API listener down with it: log it, and the scrape reads as down.
    try {
      const metrics = new Metrics({ tracker, gateway, capUsd, pool, cortex, links: () => links.last, ollamaUrl });
      Bun.serve({ hostname: process.env.LLM_METRICS_BIND || "127.0.0.1", port: Number(metricsPort), idleTimeout: IDLE_TIMEOUT_SECONDS, fetch: createMetricsApp(metrics) });
      console.log(`metrics on ${process.env.LLM_METRICS_BIND || "127.0.0.1"}:${metricsPort}`);
    } catch (e) {
      console.error(`metrics listener failed to start: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(emitter ? `kafka emitter: on, topic ${emitter.stats().topic}` : "kafka emitter: off (KAFKA_BROKERS is unset)");
  console.log(`listening on :${config.port}`);
} catch (e) {
  if (!(e instanceof ConfigError) && !(e instanceof CallerTokenError) && !(e instanceof DoorConfigError)) throw e;
  // Exit 2 is the contract the CI smoke test checks: no config, no service.
  console.error(`config error: ${e.message}`);
  process.exit(2);
}
