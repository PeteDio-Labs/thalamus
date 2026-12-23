# Moving callers off `/v1/chat`

Status: option A chosen by the coordinator on 2026-12-23, for PET-1074. Option B stays written down as the alternative. No code changes with this note.

**Answer first.** Do not repoint Reflex and Pulse at `/v1/chat/completions` as the item title says. That route is the coder door, and a call to it runs on the coder model and opens a coding lease. The coordinator chose to keep `/v1/chat` as the lab's own door and to reword PET-1074 to match. If Pedro wants one OpenAI-shaped door later, the steps below do it without a flag day.

## What each route does today

| | `/v1/chat` | `/v1/chat/completions` |
|---|---|---|
| Shape | Ollama messages, tools and `format` | OpenAI chat completions, streaming included |
| Token | A per-caller token from `LLM_CALLER_TOKENS`, or the shared token | A coder token from `LLM_CODER_TOKENS` |
| Model | Cortex plans the lane from the job class | Always the coder lane |
| Side effect | None | Every request opens or renews the coding lease |
| Caller | Reflex and Pulse, through `src/clients/llmGateway.ts` in `reflex` | Coding CLIs such as Qwen Code |

The coding lease moves Reflex and Pulse traffic to the floor lane while the coder holds the boost card. If Reflex and Pulse called the coder door, each of their calls would renew that lease and run on the coder model.

## Options

**A. Keep `/v1/chat` (chosen).** It already carries per-caller tokens, job classes, `idempotent` and the JSON schema in `format`. Reword PET-1074 to "document `/v1/chat` as the lab door and keep the coder door separate". Nothing to deploy.

**B. One OpenAI-shaped door (alternative, not chosen).** `/v1/chat/completions` picks its path from the token. A coder token takes the coder path as today. A caller token takes a general path that plans the lane like `/v1/chat` does. Then Reflex and Pulse move, and `/v1/chat` goes.

## Steps for option B (not started)

Each step is its own pull request and can stop at any point.

1. **Add a `route` field to the `llm_call` line.** It names `chat` or `completions`. The gateway then shows which callers still use the old route. This adds no access.
2. **Add the general path.** A caller token on `/v1/chat/completions` runs through `gateway.ask` with the same job classes as `/v1/chat`. Startup refuses a name that appears in both `LLM_CALLER_TOKENS` and `LLM_CODER_TOKENS`, so no token takes the coder path by accident. The path translates three things: OpenAI `tool_calls` carry `arguments` as a JSON string where Ollama sends an object, `response_format` with `json_schema` becomes `format`, and the reply nests under `choices[0].message`. It does not stream at first. The path accepts only callers that already hold a token, so it adds no access.
3. **Switch Reflex per caller.** `src/clients/llmGateway.ts` already has a per-caller switch for job classes. Add one that picks the route, parse the OpenAI reply, and keep the single fallback when the gateway is unreachable. Turn it on for one caller at a time, Pulse first because it has the tool loop.
4. **Watch for seven days.** Compare error rate and latency by route, using the `route` field.
5. **Remove `/v1/chat`.** Do this only when step 1's field shows no calls for seven days. A caller I did not find would break, so search the other repos for `/v1/chat` first.

## Rollback

| Step | Roll back by |
|---|---|
| 1, 2 | Revert the pull request and deploy. No caller depends on either. |
| 3 | Turn the per-caller switch off. Calls return to `/v1/chat` with no gateway deploy. |
| 5 | Revert the removal and deploy. Do not remove the route before step 4 passes. |

## What needs a tap or Pedro's yes

| Item | Needs |
|---|---|
| This note | Nothing. It is documentation. |
| Choosing A or B | Pedro's yes: it changes PET-1074's goal. |
| Steps 1 and 2 reaching the lab | A deploy of the gateway on 237 through `petedio-iac`, which Pedro runs. |
| Step 3 switch values | A change to host variables in `petedio-iac`, which applies on a tap. |
| Step 5 | Pedro's yes, because it removes a route. |

## What I checked and what I did not

- I searched `reflex`, `hippocampus`, `petedio-search`, `petedio-media-control` and `petedio-workspace` for `/v1/chat`. Only `reflex` calls it: `src/clients/llmGateway.ts`, and `src/review-replay/run.ts`. I did not search `petedio-iac`, the Mac or other hosts, so step 5 needs the `route` field from step 1 as the real proof.
- The Reflex client has no streaming code, so step 2 leaves streaming out.
- I did not check whether a coding CLI would also hold a caller token. Today it holds only a coder token.
