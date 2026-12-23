import { describe, expect, test } from "bun:test";
import { createProposalRoute, loadProposals } from "./route";

const token = "n".repeat(32);
const env = { LLM_PROPOSAL_TOKENS: `n8n=${token}`, SEARCH_URL: "http://s", SEARCH_TOKEN: "k" };
const chunk = "The nightly backup job runs on pve03 and skips guest 223 since November.";
const search = async () => Response.json({ hits: [{ id: "vault:b#0", ref: "b", source: "vault", text: chunk }] });
const answers = {
  needs: { needs: [{ result: "explain the backup monitors", subject: "backup", kind: "change" }] },
  title: { title: "t", summary: "s", risk: "r", rollback: "b", claims: [{ text: "Backups skip guest 223", chunk: "C1", quote: "runs on pve03 and skips guest 223" }] },
  name: { name: "Explain the backup monitors", body: "b", reads: "", fails_when: "", claims: [1] },
};

type Gw = Parameters<typeof createProposalRoute>[1];
function gateway(gate: Promise<void> = Promise.resolve()) {
  const callers: string[] = [];
  const g = {
    ask: async (q: { caller: string; lane?: string; jsonSchema: { properties: object } }) => {
      const step = (["needs", "title", "name"] as const).find((k) => k in q.jsonSchema.properties);
      await gate;
      callers.push(`${q.caller}:${q.lane}`);
      return { ok: true, text: q.lane === "laptop" ? JSON.stringify(answers[step!]) : '{"supported":true,"why":""}', record: { model: q.lane, result: "ok" } };
    },
  } as unknown as Gw;
  return { g, callers };
}
const post = (body: unknown, bearer = token) => new Request("http://x/v1/proposals", { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
const goal = "Explain the backup monitors";

describe("proposal route", () => {
  test("runs a goal under the token's caller name and returns the checked tickets", async () => {
    const { g, callers } = gateway();
    const res = await createProposalRoute(loadProposals(env)!, g, search)(post({ goal }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toHaveLength(1);
    expect(callers).toEqual(["n8n:laptop", "n8n:laptop", "n8n:3060ti", "n8n:laptop", "n8n:3060ti"]);
  });

  test("refuses a bad token, extra fields and a second run", async () => {
    let open = () => {};
    const { g } = gateway(new Promise<void>((r) => (open = r)));
    const route = createProposalRoute(loadProposals(env)!, g, search);
    let lifted = 0;
    expect((await route(post({ goal }, "x".repeat(32)), () => lifted++)).status).toBe(401);
    expect((await route(post({ goal: "short" }), () => lifted++)).status).toBe(400);
    expect(lifted).toBe(0); // no refused request gets to hold its socket open
    expect((await route(post({ goal, lane: "laptop" }))).status).toBe(400);
    const first = route(post({ goal }));
    await Bun.sleep(5);
    expect((await route(post({ goal }))).status).toBe(429);
    open();
    expect((await first).status).toBe(200);
  });

  test("is off with no token, and will not start half set or with a shared token", () => {
    expect(loadProposals({})).toBeNull();
    expect(() => loadProposals({ LLM_PROPOSAL_TOKENS: env.LLM_PROPOSAL_TOKENS })).toThrow("SEARCH_URL");
    expect(() => loadProposals({ ...env, LLM_ASK_TOKEN: token })).toThrow("ask token");
    expect(() => loadProposals({ ...env, LLM_CALLER_TOKENS: `reflex=${token}` })).toThrow("ask token");
    expect(() => loadProposals({ ...env, LLM_DOOR_TOKENS: `mcp=${token}` })).toThrow("ask token");
  });
});
