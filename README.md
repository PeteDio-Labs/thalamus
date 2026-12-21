# petedio-llm

A Bun and TypeScript service skeleton with CI, built to sit behind Cloudflare Access. It has:

- **Fail-closed config** (`src/config.ts`). A blank `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD`, or a bad `PORT`, stops startup with exit code 2.
- **Access JWT verification** (`src/auth.ts`, copied from petedio-usaa). It checks signature, algorithm, expiry, issuer and audience. It never reads a plain identity header.
- **A `/health` route** with one flag per dependency, and a 503 when any is down. Pass `checks` to `createApp`.
- **Tests** for each guard, ESLint, `tsc --noEmit`, and a `ci` workflow that lints, type checks, tests, compiles and
  smoke-tests that the binary refuses to start without its config.

## Use the template

1. On GitHub, choose **Use this template** on `petedio-llm` and create the new repo. The source of truth for
   this template is `templates/api/` in `petedio-workspace`. Change it there first, then sync this repo.
2. Replace `petedio-llm` in `package.json`, `.github/workflows/ci.yml` (the build and smoke-test steps) and `build:binary`.
3. Requires Bun 1.4.4 or later. Run `bun install` and commit `bun.lock`. CI installs with `--frozen-lockfile` and
   fails without it.
4. Run `bun run lint && bun run typecheck && bun test`.
5. Protect `main` and require the `check` job.

The frontend pair is `petedio-spa-template`. Its `/api/health` call matches this template's `/health` and `/api/health` routes.

Deploy is not part of the template. Add it when the app has a host, modeled on pete-bot's
`deploy.yml`.

## The model gateway (`src/llm/`)

Every model request goes through `Gateway.ask`. It queues per provider (lower `priority` runs first), refuses a hosted call once recorded spend across Haiku, Sonnet and Opus reaches the monthly cap (default 100), applies a deadline, and writes one audit record whatever the result, refusals included. A record holds the id, caller, model, prompt and response hashes, tokens, cost, queue and run time, and result. It never holds text. The id hashes the caller and `requestId`, so a replay carries the same id. Records go to a ring buffer, to stdout as an `llm_call` JSON line, and to Loki when `LLM_LOKI_URL` is set.

| Route | Auth | Use |
|---|---|---|
| `POST /v1/ask` | bearer `LLM_ASK_TOKEN` (empty refuses all) | A service asks a model. `provider` is `ollama`, `haiku`, `sonnet` or `opus`. Unknown fields are refused. 429 when the hosted cap is reached. |
| `POST /v1/chat` | bearer `LLM_ASK_TOKEN` | lab-agent's tool loop. Ollama-shaped `messages`, optional `tools`, `format: "json"`, `numCtx`. Runs on the local model only, and the caller cannot pick one. Refuses a body over 200 KB. Returns `text`, `toolCalls` and the audit record. |
| `POST /v1/batch` | bearer `LLM_ASK_TOKEN` | Submit 1-100 `requests` (`id`, `prompt`, optional `system`, `maxTokens`) to the Message Batches API at half price. `provider` is `haiku`, `sonnet` or `opus`. The gateway holds the worst case against the monthly cap while the batch runs, and answers 429 when it would pass the cap. Returns 202 with `batchId`. Off when the hosted lanes are off. |
| `GET /v1/batch/<id>` | bearer `LLM_ASK_TOKEN` | Status and counts. Once the batch has ended, the texts, and one audit record per request at half price. A batch is read once. After a gateway restart, add `?caller=<name>&provider=<name>`. |
| `GET /api/llm/calls?limit=` | Access JWT | Recent audit records, with a count of records examined. |
| `GET /api/llm/usage` | Access JWT | This month's calls, tokens and cost per model, the cap and queue depth. |

| Variable | Default | Effect |
| --- | --- | --- |
| `LLM_OLLAMA_URL`, `LLM_OLLAMA_MODEL` | `http://192.168.50.246:11434`, `qwen3:8b` | The local lane. |
| `LLM_OLLAMA_LANES` | unset | Round robin across Ollama servers: `name=url` or `name=url\|model`, comma-separated. A call goes to the next idle lane. A lane that refuses a connection is skipped for 30 s. Each lane runs one call at a time. A malformed value is ignored and `LLM_OLLAMA_URL` runs alone. Each record names its `lane`. A `POST /v1/ask` body may add `lane` (run there only, no failover) and `numCtx` (2048-32768, Ollama only) for benchmarks. |
| `LLM_BIND` | `127.0.0.1` | The listen address. The default keeps the service on the host. |
| `LLM_ANTHROPIC_ENABLED` | off | Turns on the hosted lanes (`haiku`, `sonnet`, `opus`). With it on, the gateway reads the key from Vault. With it off, no hosted lane exists, and an `ANTHROPIC_API_KEY` in the environment is ignored. |
| `LLM_VAULT_ADDR`, `LLM_VAULT_CACERT` | none | Vault's address and the PEM file of the CA that signed its certificate. |
| `LLM_VAULT_TOKEN_FILE`, or `LLM_VAULT_ROLE_ID_FILE` and `LLM_VAULT_SECRET_ID_FILE` | none | How the gateway authenticates to Vault: a token file, read on each attempt, or AppRole files. The deploy places the files. No credential is in the environment. |
| `LLM_ANTHROPIC_VAULT_MOUNT`, `_PATH`, `_FIELD` | `kv`, `services/anthropic`, `api_key` | Where the key lives (KV v2). |
| `LLM_ANTHROPIC_MONTHLY_CAP_USD` | 100 (`LLM_HAIKU_MONTHLY_CAP_USD` still works) | One cap for all hosted lanes together. |
| `LLM_ANTHROPIC_EFFORT` | `low` | `output_config.effort` on every hosted call. Thinking bills as output, so `low` keeps routine calls cheap. |
| `LLM_<HAIKU\|SONNET\|OPUS>_MODEL`, `_USD_PER_MTOK_IN`, `_OUT`, `_TIMEOUT_MS` | `claude-haiku-5-5` at $0.10 and $0.50, `claude-sonnet-5-5` at $2 and $10, `claude-opus-5-5` at $4 and $20 | Prices come from Anthropic's pricing page (read 2026-12-08). Haiku 5.5 charges $0.50 and $2.50 for a prompt over 100,000 tokens, and the gateway applies that. |

### The hosted key

With the flag on, the gateway starts without a key and asks Vault for it. Vault seals every night around 02:45, so a failed read is normal: the gateway keeps any key it already holds, records why the read failed, and retries every minute until it has one, then refreshes every six hours. Until a key loads, a hosted call returns an error record that names Vault. The key stays in memory. It is never logged, never in an audit record and never in a link report.

### Link reports to Loki

Every minute the gateway probes Ollama (`/api/version`) and, when a key is loaded, Anthropic (`/v1/models?limit=1`, which spends no tokens). It pushes a `link_status` event to Loki (`job="llm-gateway"`, `event="link_status"`) when either link or the key state changes, and at least every five minutes as a heartbeat, so a silent stream means a stopped gateway. A report names what it examined:

```json
{"event":"link_status","changed":false,"probed_at":"2026-12-08T10:00:00.000Z","examined":2,
 "ollama":{"up":true,"ms":14},
 "anthropic":{"enabled":true,"key":"loaded","key_loaded_at":"2026-12-08T09:58:01.000Z","connected":true,"ms":212}}
```

`key` is one of `off`, `pending`, `loaded`, `vault_unreachable`, `vault_sealed`, `vault_denied`, `secret_missing`. `connected` is `null` when there is no key to probe, `false` when Anthropic refused the key or did not answer. `GET /api/llm/usage` returns the latest report as `links`.

The hosted-spend counter never evicts, so Ollama traffic cannot push spend out. At startup the gateway reads this month's `llm_call` records back from Loki (`job="llm-gateway"`) and adds their cost, so a restart does not reset the cap. It logs `spend restore:` with the records read, or the reason it read none. If Loki is down, the cap counts from that start. `GET /api/llm/usage` returns `hostedSpendUsd` and `remainingUsd`. A request that queued before the cap was reached is checked again when it runs, and a call that fails after billing tokens (a `max_tokens` stop) still records its cost.

### Trace ids and metrics (CHG-0002)

`POST /v1/ask` and `POST /v1/chat` read an optional `x-trace-id` header (1-64 characters from `A-Za-z0-9._:-`, for example a Kuma alert ref). A malformed one is dropped, not refused. The audit record carries it as `traceId` (it falls back to `requestId`), and the reply echoes it in the same header. A record also carries `hops`: every Ollama lane the call tried, in order, so a failover shows as two names. The `llm_call` line in Loki holds both, so `{job="llm-gateway"} |= "<id>"` finds the call. The id is for tracing and grants nothing.

Set `LLM_METRICS_PORT` to serve Prometheus metrics on a second listener (`LLM_METRICS_BIND`, default `127.0.0.1`). It answers `GET /metrics` and nothing else, so the API stays on loopback. It is off until the port is set, and it carries counts, caller names and lane names, never text. A scrape probes each lane's `/api/version`.

| Metric | Type | Labels |
| --- | --- | --- |
| `thalamus_calls_total` | counter | caller, provider, lane, result |
| `thalamus_tokens_total` | counter | caller, provider, lane, direction |
| `thalamus_cost_usd_total` | counter | caller, provider |
| `thalamus_failovers_total` | counter | none |
| `thalamus_call_seconds`, `thalamus_queue_seconds` | histogram | provider, lane (queue: provider) |
| `thalamus_queue_depth` | gauge | provider |
| `thalamus_hosted_spend_usd`, `thalamus_hosted_cap_usd` | gauge | none |
| `thalamus_lane_up`, `_lane_marked_down`, `_lane_inflight` | gauge | lane |
| `thalamus_lane_last_ok_timestamp_seconds` | gauge | lane |
| `thalamus_anthropic_link_up`, `thalamus_anthropic_enabled` | gauge | none |

Counters start at zero on each process start, and Prometheus reads that as a reset. The coding mode and lease gauges join this list when the Cortex lease (thalamus#14) merges.
