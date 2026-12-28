/**
 * The process-wide gateway, built once from the environment. Ollama is always on (the LAN default).
 * The hosted lanes (Haiku, Sonnet, Opus) are behind one flag, LLM_ANTHROPIC_ENABLED. With it on, the gateway
 * reads the Anthropic key from Vault (keys.ts) and keeps retrying while Vault is sealed. With it off, nothing
 * hosted is configured, and an ANTHROPIC_API_KEY in the environment is ignored. Prices are USD per million tokens
 * from Anthropic's pricing page (read 2026-12-08), and env can override them.
 */
import { Gateway } from './gateway';
import { Tracker } from './tracker';
import { anthropicProvider, ollamaProvider, type Effort } from './providers';
import { KeyHolder, VaultKeySource } from './keys';
import { LinkMonitor } from './links';
import { OllamaPool, parseLanes } from './pool';
import { emitterFromEnv, type Emitter } from './emitter';
import { ConfigError } from '../config';
import { LaterQueue } from '../later';
import { Cortex, parseLanes as parseCortexLanes, parseRender } from '../cortex/cortex';
import { cortexProvider } from '../cortex/provider';
import { parseCoderTokens, type CoderAuth } from '../cortex/openai';
import { Batcher } from './batch';

const num = (v: string | undefined, d: number): number => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
};
const flag = (v: string | undefined): boolean => ['1', 'true', 'on', 'yes'].includes((v ?? '').trim().toLowerCase());
const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface Runtime {
  gateway: Gateway;
  tracker: Tracker;
  holder: KeyHolder;
  links: LinkMonitor;
  /** The Ollama lane pool, or null when one URL runs alone or Cortex runs. */
  pool: OllamaPool | null;
  /** The GPU pool. Absent when LLM_CORTEX_LANES is unset, and the gateway keeps its one Ollama lane. */
  cortex?: Cortex;
  later: LaterQueue;
  coderAuth: CoderAuth;
  /** The hosted batch lane. Absent when LLM_ANTHROPIC_ENABLED is off. */
  batcher?: Batcher;
  capUsd: number;
  /** The Kafka call-record feed, or null when KAFKA_BROKERS is unset. */
  emitter: Emitter | null;
  /** Starts the Vault key loader and the link monitor. Returns a stop function. */
  start: () => () => void;
}

let rt: Runtime | null = null;

export async function getLlm(env: NodeJS.ProcessEnv = process.env): Promise<Runtime> {
  if (rt) return rt;
  const emitter = await emitterFromEnv(env);
  const tracker = new Tracker({ lokiUrl: env.LLM_LOKI_URL || undefined, onRecord: emitter ? (r) => emitter.emit(r) : undefined });
  const ollamaUrl = env.LLM_OLLAMA_URL || 'http://192.168.50.246:11434';
  const enabled = flag(env.LLM_ANTHROPIC_ENABLED);
  const holder = new KeyHolder(enabled);
  const ollamaModel = env.LLM_OLLAMA_MODEL || 'qwen3:8b';
  // LLM_OLLAMA_LANES turns on round robin across several Ollama servers. Unset, the single LLM_OLLAMA_URL lane runs as before.
  const lanes = parseLanes(env.LLM_OLLAMA_LANES, ollamaModel);
  const pool = lanes.length ? new OllamaPool(lanes) : null;
  const providers: ConstructorParameters<typeof Gateway>[0]['providers'] = {
    ollama: {
      model: ollamaModel,
      call: pool ? pool.call : ollamaProvider(ollamaUrl, ollamaModel),
      // One call at a time per lane.
      concurrency: pool ? lanes.length : 1,
      usdPerMTokIn: 0,
      usdPerMTokOut: 0,
      timeoutMs: num(env.LLM_OLLAMA_TIMEOUT_MS, 60_000),
      ...(pool ? { lanes: lanes.map((l) => l.name) } : {}),
    },
  };
  // Cortex (PET-1066): a pool of lanes behind the `ollama` provider. A bad LLM_CORTEX_LANES stops startup.
  const lanesRaw = env.LLM_CORTEX_LANES?.trim();
  let cortex: Cortex | undefined;
  if (lanesRaw) {
    const idleMs = num(env.LLM_CODING_IDLE_MS, 600_000);
    if (idleMs < 1000) throw new ConfigError('LLM_CODING_IDLE_MS must be at least 1000');
    if (pool) console.warn('LLM_CORTEX_LANES is set, so LLM_OLLAMA_LANES is ignored; pinned lane names are Cortex lane ids');
    const cortexLanes = parseCortexLanes(lanesRaw);
    cortex = new Cortex(cortexLanes, { idleMs, render: parseRender(env.LLM_RENDER_STATUS_URL, env.LLM_RENDER_LANES, cortexLanes) });
    providers.ollama!.call = cortexProvider(cortex);
    const pooled = cortex;
    providers.ollama!.concurrency = () => pooled.slots();
    providers.ollama!.lanes = cortex.lanes.map((l) => l.id);
  }
  const { auth: coderAuth, skipped: coderSkipped } = parseCoderTokens(env.LLM_CODER_TOKENS);
  if (coderSkipped) throw new ConfigError(`LLM_CODER_TOKENS has ${coderSkipped} malformed entries (each must be name=token, with a token of 24 or more characters)`);
  if (coderAuth.tokens.size && !cortex) throw new ConfigError('LLM_CODER_TOKENS needs LLM_CORTEX_LANES');
  let source: VaultKeySource | null = null;
  if (enabled) {
    const effortRaw = env.LLM_ANTHROPIC_EFFORT || 'low';
    const effort = (EFFORTS.includes(effortRaw) ? effortRaw : 'low') as Effort;
    const tier = (name: 'HAIKU' | 'SONNET' | 'OPUS', model: string, usdIn: number, usdOut: number, concurrency: number, timeoutMs: number) => ({
      model: env[`LLM_${name}_MODEL`] || model,
      call: anthropicProvider(holder.get, env[`LLM_${name}_MODEL`] || model, effort),
      concurrency,
      usdPerMTokIn: num(env[`LLM_${name}_USD_PER_MTOK_IN`], usdIn),
      usdPerMTokOut: num(env[`LLM_${name}_USD_PER_MTOK_OUT`], usdOut),
      timeoutMs: num(env[`LLM_${name}_TIMEOUT_MS`], timeoutMs),
    });
    // Haiku 5.5 charges more for a prompt over 100,000 tokens: $0.50 in and $2.50 out.
    providers.haiku = { ...tier('HAIKU', 'claude-haiku-5-5', 0.1, 0.5, 2, 30_000), longPrompt: { tokens: 100_000, usdPerMTokIn: 0.5, usdPerMTokOut: 2.5 } };
    providers.sonnet = tier('SONNET', 'claude-sonnet-5-5', 2, 10, 2, 60_000);
    providers.opus = tier('OPUS', 'claude-opus-5-5', 4, 20, 1, 120_000);
    const addr = env.LLM_VAULT_ADDR || '';
    const ca = env.LLM_VAULT_CACERT ? await Bun.file(env.LLM_VAULT_CACERT).text() : '';
    source = new VaultKeySource({
      addr,
      mount: env.LLM_ANTHROPIC_VAULT_MOUNT || 'kv',
      path: env.LLM_ANTHROPIC_VAULT_PATH || 'services/anthropic',
      field: env.LLM_ANTHROPIC_VAULT_FIELD || 'api_key',
      tokenFile: env.LLM_VAULT_TOKEN_FILE || undefined,
      roleIdFile: env.LLM_VAULT_ROLE_ID_FILE || undefined,
      secretIdFile: env.LLM_VAULT_SECRET_ID_FILE || undefined,
      caPem: ca || undefined,
    });
    if (!addr) holder.fail('vault_unreachable', 'LLM_VAULT_ADDR is not set');
  }
  const capUsd = num(env.LLM_ANTHROPIC_MONTHLY_CAP_USD ?? env.LLM_HAIKU_MONTHLY_CAP_USD, 100);
  const links = new LinkMonitor({ ollamaUrl, holder, lokiUrl: env.LLM_LOKI_URL || undefined });
  const start = () => {
    const stopKeys = source && env.LLM_VAULT_ADDR ? source.start(holder) : () => {};
    const stopLinks = links.start();
    const stopCortex = cortex ? cortex.start() : () => {};
    const stopEmitter = emitter ? emitter.start() : () => {};
    const draining = setInterval(() => void later.drain(), 15_000);
    return () => {
      clearInterval(draining);
      stopKeys();
      stopLinks();
      stopCortex();
      stopEmitter();
    };
  };
  const batcher = enabled ? new Batcher({ getKey: holder.get, setups: providers, tracker, capUsd, effort: env.LLM_ANTHROPIC_EFFORT || 'low' }) : undefined;
  const live = new Set((env.LLM_RENDER_LIVE_CALLERS ?? 'kuma-triage').split(',').map((s) => s.trim()).filter(Boolean));
  const renderMode = cortex ? { active: () => cortex!.renderingAll(), live, lend: () => cortex!.lend() } : undefined;
  const gateway = new Gateway({ providers, tracker, hostedMonthlyCapUsd: capUsd, renderMode });
  const later = new LaterQueue({ ask: (req) => gateway.ask(req), held: () => cortex?.renderingAll() ?? false, path: env.LLM_QUEUE_DB || undefined });
  rt = { later, gateway, tracker, holder, links, pool, batcher, cortex, coderAuth, capUsd, emitter, start };
  if (cortex) cortex.onSlots = () => rt!.gateway.kick('ollama');
  return rt;
}
