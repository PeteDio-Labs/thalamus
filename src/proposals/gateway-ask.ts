/** Every model call goes through Thalamus's `POST /v1/ask`, so it is queued and audited like any other. */
import type { Ask } from "./check";

/** The shared ask token needs a caller in the body. A per-caller token must be the `proposals=` one. */
const CALLER = "proposals";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function gatewayAsk(base: string, token: string, f: Fetch = fetch): Ask {
  const url = `${base.replace(/\/$/, "")}/v1/ask`;
  // `/v1/ask` refuses a field it does not know, and the deadline is the service's to set.
  return async (full) => {
    const req = { ...full };
    delete req.timeoutMs;
    const res = await f(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama", caller: CALLER, ...req }),
      signal: AbortSignal.timeout(600_000),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; text?: string; error?: string; record?: { result?: string; error?: string; model?: string } } | null;
    if (!res.ok || !body?.ok || typeof body.text !== "string" || !body.record?.model) throw new Error(`thalamus answered ${res.status} ${body?.record?.result ?? body?.error ?? ""} ${body?.record?.error ?? ""}`.trim());
    return { text: body.text, model: body.record.model };
  };
}
