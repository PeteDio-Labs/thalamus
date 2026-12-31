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
| `POST /v1/ask` | bearer from `LLM_CALLER_TOKENS` (one per caller), or the legacy `LLM_ASK_TOKEN` | A service asks a model. `provider` is `ollama`, `haiku`, `sonnet` or `opus`. Unknown fields are refused. 429 when the hosted cap is reached. |
| `POST /v1/chat` | same bearers as `/v1/ask` | lab-agent's tool loop. Ollama-shaped `messages`, optional `tools`, `format: "json"`, `numCtx`. Runs on the local model only, and the caller cannot pick one. Refuses a body over 200 KB. Returns `text`, `toolCalls` and the audit record. |
| `POST /v1/batch` | same bearers as `/v1/ask` | Submit 1-100 `requests` (`id`, `prompt`, optional `system`, `maxTokens`) to the Message Batches API at half price. `provider` is `haiku`, `sonnet` or `opus`. The gateway holds the worst case against the monthly cap while the batch runs, and answers 429 when it would pass the cap. Returns 202 with `batchId`. Off when the hosted lanes are off. |
| `GET /v1/batch/<id>` | same bearers as `/v1/ask` | Status and counts. Once the batch has ended, the texts, and one audit record per request at half price. A batch is read once. After a gateway restart, add `?caller=<name>&provider=<name>`. |
| `GET /v1/usage` | bearer, as `/v1/ask` | This month's `capUsd`, `hostedSpendUsd` and `remainingUsd`. Totals only. |
| `GET /api/llm/calls?limit=` | Access JWT | Recent audit records, with a count of records examined. |
| `POST /v1/record` | `LLM_ASK_TOKEN` bearer | Writes one audit record for a model call that ran elsewhere, such as a Codex review on 248 (`PET-1214`). It runs no model, and the record has no text, tokens or cost. Fields: `caller`, `model`, `effort`, `seconds`, `result` (`ok`, `error`, `timeout`, `rate_limited`), `requestId`. |
| `GET /api/llm/usage` | Access JWT | This month's calls, tokens and cost per model, the cap and queue depth. |

### Job classes, schemas and retries (PET-1074)

`POST /v1/ask` and `POST /v1/chat` take three more fields. `GET /api/llm/jobs` (Access JWT) lists the classes.

| Field | Routes | Effect |
| --- | --- | --- |
| `job` | ask, chat | A class: `cortex/fast` (priority 0, 300 tokens, 4K window, idempotent), `cortex/think` (1500 tokens, 16K window) or `cortex/tools` (1024 tokens, 8K window). It fills `priority`, `maxTokens`, `numCtx` and `idempotent` where the request left them unset. A field you set wins. An unknown class is a 502 with the reason on the record. The record carries `job`. |
| `idempotent` | ask, chat | `true` retries once on a timeout. The retry is its own audited record with `retry: true`, and the cap counts both. An error, a refusal or a full queue is never retried. Set it only on a call with no side effects. |
| `jsonSchema` | ask | Ollama only. A JSON schema object (under 20 KB), passed through as Ollama's `format`. On `/v1/chat`, `format` takes the word `json` or a schema object. |

### The model doors (`src/doors/`)

Three OpenAI-shaped routes sit beside `/v1/ask`. Each has its own per-caller bearer from `LLM_DOOR_TOKENS` (`name=token`, tokens of 24 or more characters), so the audit names the caller. A door exists only when its setting is present. A malformed setting, or a door with no token, stops startup. Each call, refused ones included, writes one audit record with hashes and lengths, never the text, the image or the audio. Door calls are recorded under provider `ollama`, with the lane model in `model`. `/health` has no flag for the door upstreams, so make one live call per door after a deploy. The caller's `model` field is ignored: the lane picks the model.

| Route | Setting | Behavior |
|---|---|---|
| `POST /v1/embeddings` | `LLM_EMBED_LANES` (`name=url[\|model]`, comma-separated), `LLM_EMBED_MODEL` (default `qwen3-embedding:0.6b`) | `input` is one string or up to 64 strings of up to 8000 chars. Uses Ollama's `/api/embed`. The lanes are in failover order: the first one serves every call, and a refused connection, 401, 403, 502 or 503 moves a call to the next one. A lane that times out, resets, answers 404 or 5xx, or sends a bad reply fails that call and is skipped for 30 s. Startup refuses lanes that name different models. `encoding_format` may be `float` or `base64`. Every lane serves one model, so an index built on one lane stays valid on another. |
| `POST /v1/images/generations` | `LLM_IMAGE_URL`, `LLM_IMAGE_MODEL`, optional `LLM_IMAGE_TOKEN` (sent to the lane as a bearer; the ComfyUI shim requires one) | Forwards to any server that speaks this route. One image per call (`n` is 1), base64 PNG only, sizes 512, 768 or 1024 square, a 300 s deadline, and one request at a time (a second gets 429). Unknown fields are refused, `quality`, `style` and `user` are accepted and ignored, and a reply that is not JSON with one `b64_json` image is a 502. |
| `POST /v1/audio/transcriptions` | `LLM_WHISPER_URL`, `LLM_WHISPER_MODEL`, optional `LLM_WHISPER_TOKEN` | Multipart upload up to 25 MB, forwarded to a Whisper server with the lane's model. `language` and `response_format` (`json`, `text`, `verbose_json`) pass through. Two at a time. |

The image and Whisper lanes need a server that speaks the OpenAI route. Thalamus does not run a model, and ComfyUI does not speak this route, so the image lane needs a small adapter in front of it. The image model is not chosen: it waits on PET-1209's GPU test on Otto.

### The ComfyUI image shim (`src/shims/`)

ComfyUI speaks its own graph API, not `POST /v1/images/generations`, so the image door needs a translator. The shim is a separate process that runs on the host with ComfyUI. It fills a workflow template, queues it, waits for the PNG and returns it as base64. Point `LLM_IMAGE_URL` at the shim.

| Setting | Effect |
|---|---|
| `SHIM_TOKEN` | Required, 24 or more characters. The shim exits 2 without it. Thalamus sends it as the upstream bearer. |
| `COMFY_URL`, `SHIM_BIND`, `SHIM_PORT` | ComfyUI's address (default `http://127.0.0.1:8188`) and where the shim listens (default `127.0.0.1:8189`). |
| `COMFY_CHECKPOINT` | The SDXL checkpoint file name. The built-in workflow is SDXL text to image. |
| `COMFY_WORKFLOW_FILE` | An API-format workflow for another model, such as FLUX.1 schnell. It uses `{{prompt}}`, `{{width}}`, `{{height}}` and `{{seed}}`, and the shim refuses a file with no `{{prompt}}`. |

Run `bun run build:shim`, then start `dist/comfyui-shim`. `GET /health` reports whether ComfyUI answers. One image runs at a time, and a second request gets 429. The deadline is 240 s, and a timed-out job is interrupted and dropped from ComfyUI's queue. The model, the workflow and the checkpoint wait on PET-1209's GPU test on Otto, and nothing here has run against a real ComfyUI. After each image the shim asks ComfyUI to unload its models, and while an image runs the gateway sends other work to the floor lane and asks the boost lane to drop its models.

### Change proposals (`src/proposals/`, `CHG-0031`)

`bun run propose` plans a change proposal as a state machine (`src/proposals/machine.ts`). Code walks the steps: list what the goal asks, search for each, read whole the short document the searches keep landing on, draft facts, check them on the other GPU, write one ticket per ask, gate it, and rewrite a refused one once. When a kept change task already does another ask, that ask is met and no second task is written. `passed` is true only when every ask has a kept ticket, and `needs` names the ones that do not. It files nothing.

Each step loads its prompt from a skill file in `src/proposals/skills/`. To teach the planner a topic, add a file under `skills/topics/` with a `when:` line of words, and list it in `skills/index.ts`. To file the passed tickets in Backlog, run `bun run --silent file-proposal -- proposal.json --desk <petedio-pm clone on main>`. It queues an epic and up to 6 tickets. Run it again after the drain, and it opens one CHG that holds them. It exits 3 while there is something left to do, and never calls Plane. Without `--desk` it prints the intents.

`bun run draft-patch -- --root <repo> --file <path> --ticket "..."` has one GPU propose find-and-replace edits to up to 3 named files, and another review them (`PET-1269`). It writes them to the working tree only when each `find` occurs once and the review accepts. Pass `--context <path>` for a file both models read and neither edits, such as the test the change has to pass. A refused draft is written again once, with the reason. It runs nothing and commits nothing, and it never edits `.git`, `.github`, `.claude`, `.husky`, `.env*`, `package.json` or `CLAUDE.md`. Read the diff before you run tests, because tests run the code.

`POST /v1/proposals` runs the same pipeline for n8n. It exists only when `LLM_PROPOSAL_TOKENS` (`name=token`), `SEARCH_URL` and `SEARCH_TOKEN` are set. Those tokens open no other route, and startup refuses one that is also an ask token. The body is `{"goal": "..."}` and nothing else. One run goes at a time, a second gets 429, and the route files nothing. `LLM_PROPOSAL_DRAFT_LANE` and `LLM_PROPOSAL_CHECK_LANE` default to `laptop` and `3060ti`.

1. The packer cuts sources into at most 8 chunks of 1,800 characters. Sources are Recall hits (`--query`), Prometheus queries (`--prom`, a live read) and files (`--file`).
2. The draft lane writes JSON. Each claim cites a chunk and quotes it.
3. Code checks that the quote is in the chunk. The check lane then judges the claim. A judge failure fails the claim.
4. A ticket is kept only when every claim it cites passed and the check lane accepts the ticket text. The title, summary, risk and rollback text is not checked. A judge that ran the drafting model fails the claim. So does a claim that guesses ("may", "likely") when its quote does not.

```bash
LLM_URL=http://127.0.0.1:3100 LLM_CALLER_TOKEN=... SEARCH_URL=http://192.168.50.12:8526 SEARCH_TOKEN=... \
  bun run propose -- --goal "Cut alert noise from the backup job" --out proposal.json
```

`LLM_CALLER_TOKEN` is a `proposals=` entry in `LLM_CALLER_TOKENS`. `PROMETHEUS_URL` is needed with `--prom`. `--draft-lane` defaults to `laptop` and `--check-lane` to `3060ti`, and the two must differ. The command exits 1 when something the goal asks has no kept ticket. `file-proposal` still files the kept ones, and the epic names what is missing.

| Variable | Default | Effect |
| --- | --- | --- |
| `LLM_OLLAMA_URL`, `LLM_OLLAMA_MODEL` | `http://192.168.50.246:11434`, `qwen3:8b` | The local lane. |
| `LLM_LANE_AUTH` | unset | `origin=token,...` for Ollama lanes behind a token door, such as `http://192.168.50.246:11444=<token>`. The token goes only to that exact origin, on every call: chat, health probe, unload, coder and embeddings. A token is at least 24 characters, and a malformed entry stops startup. |
| `LLM_OLLAMA_LANES` | unset | Round robin across Ollama servers: `name=url` or `name=url\|model`, comma-separated. A call goes to the next idle lane. A lane that refuses a connection is skipped for 30 s. Each lane runs one call at a time. A malformed value is ignored and `LLM_OLLAMA_URL` runs alone. Each record names its `lane`. A `POST /v1/ask` body may add `lane` (run there only, no failover) and `numCtx` (2048-32768, Ollama only) for benchmarks. |
| `LLM_CALLER_TOKENS` | unset | One bearer per caller: `reflex=<token>,pulse=<token>`, each token at least 24 characters. The token fixes the audit `caller`: a body `caller` is optional, and one the token may not claim (see `LLM_CALLER_ALIASES`) is a 403. A malformed entry, a duplicate or a shared token stops startup with exit 2. The legacy `LLM_ASK_TOKEN` still works, trusts the body `caller`, and is retired by unsetting it once every caller has its own token. `thalamus_shared_token_requests_total` shows who still uses it. |
| `LLM_CALLER_ALIASES` | unset | Extra audit names for a token: `desk-review=reflex,lab-agent=pulse`. The `reflex` token may then send `caller: "desk-review"`. The shared `LLM_ASK_TOKEN` can't use an aliased name. A name has one owner, the owner has a token, and a name with its own token can't be an alias. A bad entry stops startup with exit 2. |
| `LLM_BIND` | `127.0.0.1` | The listen address. The default keeps the service on the host. |
| `LLM_ANTHROPIC_ENABLED` | off | Turns on the hosted lanes (`haiku`, `sonnet`, `opus`). With it on, the gateway reads the key from Vault. With it off, no hosted lane exists, and an `ANTHROPIC_API_KEY` in the environment is ignored. |
| `LLM_VAULT_ADDR`, `LLM_VAULT_CACERT` | none | Vault's address and the PEM file of the CA that signed its certificate. |
| `LLM_VAULT_TOKEN_FILE`, or `LLM_VAULT_ROLE_ID_FILE` and `LLM_VAULT_SECRET_ID_FILE` | none | How the gateway authenticates to Vault: a token file, read on each attempt, or AppRole files. The deploy places the files. No credential is in the environment. |
| `LLM_ANTHROPIC_VAULT_MOUNT`, `_PATH`, `_FIELD` | `kv`, `services/anthropic`, `api_key` | Where the key lives (KV v2). |
| `LLM_ANTHROPIC_MONTHLY_CAP_USD` | 100 (`LLM_HAIKU_MONTHLY_CAP_USD` still works) | One cap for all hosted lanes together. |
| `LLM_ANTHROPIC_EFFORT` | `low` | `output_config.effort` on every hosted call. Thinking bills as output, so `low` keeps routine calls cheap. |
| `LLM_<HAIKU\|SONNET\|OPUS>_MODEL`, `_USD_PER_MTOK_IN`, `_OUT`, `_TIMEOUT_MS` | `claude-haiku-5-5` at $0.10 and $0.50, `claude-sonnet-5-5` at $2 and $10, `claude-opus-5-5` at $4 and $20 | Prices come from Anthropic's pricing page (read 2026-12-08). Haiku 5.5 charges $0.50 and $2.50 for a prompt over 100,000 tokens, and the gateway applies that. |

### Cortex: the GPU pool (`src/cortex/`)

Cortex puts several Ollama lanes behind the `ollama` provider (PET-1066). It is off until `LLM_CORTEX_LANES` is set, and then `/v1/ask` and `/v1/chat` pick a lane for each call. A lane is one Ollama endpoint on one card. It has a role, `boost` (preferred), `floor` (always serves) or `last` (serves only when the others refuse), and a model per need: `short` (the default), `long` (a prompt over about 6,000 tokens or a `numCtx` over 8K, run at 32K context) and `coder`.

| Mode | Where a request goes |
|---|---|
| `normal` | The boost lane first, then the floor lane, then a `last` lane. A lane that is down sorts last. |
| `coding` | The floor lane, then a `last` lane, because the boost lane holds the coder. A coder request goes to a lane that has a `coder` model. |

A request to `POST /v1/chat/completions` opens a coding lease. The lease stays open while a coder request runs and for `LLM_CODING_IDLE_MS` after the last one ends. When it ends, Cortex asks the boost lane to unload the coder, so the 14B loads at once. A fallback to the next lane happens only when the failure proves the request never left (a refused or unreachable connection). A timeout propagates, as it does for every client of this gateway.

| Route | Auth | Use |
|---|---|---|
| `POST /v1/chat/completions` | bearer from `LLM_CODER_TOKENS` | OpenAI-shaped, with streaming and tool calls, for Qwen Code and similar CLIs. The lane's own OpenAI endpoint serves it. The caller cannot pick the model or lane. The body is capped at 2 MB, with two requests in flight. Each call writes one audit record with its lane, model and tokens. |
| `POST /v1/mode` | bearer `LLM_ASK_TOKEN` | Force `coding` or `normal` for 1 to 480 minutes, start `render` mode, or send `auto`. |
| `GET /v1/cortex` | same bearers as `/v1/ask` | The same status body as `/api/llm/cortex`, for a service caller such as the lab MCP (`PET-1077`). |
| `GET /v1/render` | same bearers as `/v1/ask` | How far the render is (`PET-1389`): `renderMode`, `renderAllUntil`, `cards`, `relay` (`ok`, `old` when it reports no job, `unreachable` or `none`), `job` (`id`, `done`, `total`, `secondsLeft`, or null) and `queue` (`waiting`, `running`). It reads the relay on each call. |
| `GET /api/llm/cortex` | Access JWT | Mode, lease end, override, and each lane's health. |

| Variable | Default | Effect |
| --- | --- | --- |
| `LLM_CORTEX_LANES` | unset (Cortex off) | A JSON array of lanes: `{"id":"laptop","url":"http://192.168.50.182:11434","role":"boost","models":{"short":"qwen3-gpu:14b","long":"qwen3:8b","coder":"qwen2.5-coder:14b"}}`. It needs a `floor` lane with a `short` model. A malformed list stops startup. |
| `LLM_CODER_TOKENS` | none | `name=token,name2=token2`. A token is at least 24 characters. With none set, the coder route refuses every request. It needs `LLM_CORTEX_LANES`. |
| `LLM_CODING_IDLE_MS` | `600000` | How long the lease stays open after the last coder request. |

#### Render mode (PET-1383)

`{"mode": "render", "minutes": 480}` gives every card to the renderer. Cortex holds all lanes, unloads their chat models, and tells the renderer with `POST /all?minutes=2`, which it renews every 15 s.

- A local call from a caller in `LLM_RENDER_LIVE_CALLERS` (default `kuma-triage`) goes to Haiku. A tool loop or a JSON schema cannot.
- Every other local call, and the coder route, answers 503 with `deferred:`, and its caller runs it again after the render. A caller that sends `later: true` is queued in place of that.
- A call with `"now": true` borrows the spare card for itself. The renderer leaves that card, Qwen loads on it and answers, and the card rejoins 3 minutes after the last such call. Expect about 30 s for the first one. With no card to borrow, it answers `deferred:`.
- Embeddings and speech to text run as usual.
- The mode ends after its minutes, after 15 minutes with no frame finished, after 5 minutes with no answer from the renderer, or on `auto`.
- Local calls stay deferred until the renderer takes the cancel, or its last two-minute renewal lapses. A restarted gateway cancels first, for the same reason.

#### Jobs for later (PET-1383)

`POST /v1/ask` with `"later": true` answers 202 with a job `id` at once. The jobs run one at a time at the lowest priority, after render mode ends. `GET /v1/queue` lists every job without its prompt or answer. `GET /v1/queue/<id>` gives the answer to the token that queued it. `LLM_QUEUE_DB` names the SQLite file, and with it unset the queue is in memory. A prompt is deleted when its job has run, and the answer a day later. A tool loop or a coding session cannot be queued.

#### Render holds (PET-1383)

A render job takes GPUs from the pool while it runs. It needs no token: Cortex asks the renderer, and the renderer never calls Cortex.

| Variable | Default | Effect |
| --- | --- | --- |
| `LLM_RENDER_STATUS_URL` | unset (off) | Cortex reads it every 15 s. It answers `{"holds": ["laptop"]}` while a job runs. |
| `LLM_RENDER_LANES` | unset | The only lanes a job may hold, such as `laptop,1660s,3050`. It must leave one floor lane out, which is the card that stays on Qwen. Startup refuses a list that does not. |

- The same answer can carry `"away": ["laptop"]` while a test runs on a card (`PET-1382`). An away lane follows the rules below, except that Cortex unloads its chat models only once, as the lane goes away, and then leaves the test's models alone. `GET /v1/cortex` lists it under `away`. The workspace script `scripts/gpu-bench/away.ts` sets it.
- A held lane takes no `short` or `long` request, and Cortex unloads its chat models. The embedder stays.
- A coder request still goes to its lane.
- A request pinned to a held lane fails with `is rendering`.
- A held lane is a failover: it serves only when no lane outside the hold is up, and it keeps its models then.
- While a hold is on, the gateway runs one call per free card. The rest wait in the queue, before their deadline starts.
- The image route answers 503 while a boost lane is held.
- A hold ends 60 s after the last good read, so a renderer that stops gives the cards back.

### The Kafka call feed

To log in to a broker that asks for it, set `KAFKA_SASL_USERNAME` and `KAFKA_SASL_PASSWORD` (SCRAM-SHA-512). With only one of them set, the feed is off and a line says so.

Set `KAFKA_BROKERS` (comma-separated `host:port`) to publish one JSON message per audited call to the topic `KAFKA_TOPIC` (default `llm.calls`). The log warehouse reads it. With `KAFKA_BROKERS` unset or blank the feed is off and nothing loads. A message holds `id`, `ts`, `model`, `gpu_lane`, `tokens_in`, `tokens_out`, `latency_ms`, `status`, `caller` and `cost`. It never holds prompt text, response text or an error message. `gpu_lane` is the Ollama lane, or the provider for a hosted call.

The feed never slows or fails a call. A record goes onto a buffer of 1,000 and a timer sends batches every second. When the buffer is full the oldest record drops. When a send fails, its batch drops. `GET /health` shows the counters under `emitter` (`enabled`, `buffered`, `sent`, `droppedFull`, `droppedFailed`, `lastError`, which is a fixed code such as `send_failed` and never the broker's error text), and a `kafka emitter: dropped N records` line prints when the count changes. A dropping feed does not turn `/health` red: the feed is not a dependency of a call. On shutdown the feed does not flush, so up to one second of buffered records is lost. The producer is `kafkajs`, which loads only when the feed is on. The broker must already have the topic, because the producer does not create it.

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
| `thalamus_shared_token_requests_total` | counter | route, caller. Requests that signed in with `LLM_ASK_TOKEN`. Before you unset it, check for any sample with `max_over_time(thalamus_shared_token_requests_total[7d])`, and check that the scrapes were up. `increase()` misses a series that appears once, and a restart clears the counter. The log prints `shared token used:` once for each new pair. |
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

Counters start at zero on each process start, and Prometheus reads that as a reset. With Cortex on (`LLM_CORTEX_LANES`), lane state comes from Cortex's own health probe, and `thalamus_coding_mode`, `thalamus_coding_forced`, `thalamus_coder_inflight`, `thalamus_coding_lease_ends_timestamp_seconds` and `thalamus_coding_mode_since_timestamp_seconds` report the mode and the lease.
