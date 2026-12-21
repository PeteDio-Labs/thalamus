import { createApp } from "./app";
import { createJwksFetcher, createVerifier } from "./auth";
import { ConfigError, loadConfig } from "./config";
import { IDLE_TIMEOUT_SECONDS } from "./serve-options";
import { getLlm } from "./llm/runtime";

try {
  const config = loadConfig();
  const verifier = createVerifier({
    teamDomain: config.teamDomain,
    aud: config.accessAud,
    fetchJwks: createJwksFetcher(config.teamDomain),
  });
  const { gateway, tracker, links, capUsd, emitter, start } = await getLlm();
  // Read this month's hosted spend back from Loki before serving, so a restart does not reset the cap.
  const restored = await tracker.restoreSpend();
  console.log(`spend restore: ${restored.ok ? `read ${restored.examined} records, restored $${restored.restoredUsd.toFixed(4)}` : `failed (${restored.error}); the cap may undercount this month`}`);
  const llm = {
    gateway,
    tracker,
    askToken: process.env.LLM_ASK_TOKEN ?? "",
    capUsd,
    links: () => links.last,
  };
  if (!llm.askToken) console.warn("LLM_ASK_TOKEN is not set: POST /v1/ask refuses every request");
  const ollamaUrl = (process.env.LLM_OLLAMA_URL || "http://192.168.50.246:11434").replace(/\/$/, "");
  const checks = {
    ollama: async () => (await fetch(`${ollamaUrl}/api/version`, { signal: AbortSignal.timeout(2500) })).ok,
  };
  // Loopback by default: the callers (pete-bot, lab-agent) run on the same host. LLM_BIND opens it to another address.
  Bun.serve({ hostname: process.env.LLM_BIND || "127.0.0.1", port: config.port, idleTimeout: IDLE_TIMEOUT_SECONDS, fetch: createApp({ verifier, llm, checks, emitterStats: emitter ? () => emitter.stats() : undefined }) });
  start();
  console.log(emitter ? `kafka emitter: on, topic ${emitter.stats().topic}` : "kafka emitter: off (KAFKA_BROKERS is unset)");
  console.log(`listening on :${config.port}`);
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  // Exit 2 is the contract the CI smoke test checks: no config, no service.
  console.error(`config error: ${e.message}`);
  process.exit(2);
}
