/**
 * Runs the proposal pipeline by hand: `bun run propose -- --goal "..." --query "..." [--prom <promql>] [--file path]`.
 * Writes the result as JSON and files nothing. Exits 1 when something the goal asks has no kept ticket.
 */
import { parseArgs } from "node:util";
import { gatewayAsk } from "./gateway-ask";
import { plan } from "./machine";
import { prometheus, recall, RECALL_K, wholeDoc, type Source } from "./pack";

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`propose: ${name} is not set`);
    process.exit(2);
  }
  return v;
}

const { values: a } = parseArgs({
  options: {
    goal: { type: "string" },
    query: { type: "string", multiple: true },
    prom: { type: "string", multiple: true },
    file: { type: "string", multiple: true },
    "draft-lane": { type: "string", default: "laptop" },
    "check-lane": { type: "string", default: "3060ti" },
    out: { type: "string", default: "proposal.json" },
  },
});
if (!a.goal) {
  console.error("propose: --goal is required");
  process.exit(2);
}

const sources: Source[] = [];
// Live reads first: when the pack is full, older notes drop before current facts.
for (const q of a.prom ?? []) sources.push(await prometheus(need("PROMETHEUS_URL"), q, new Date()));
for (const p of a.file ?? []) sources.push({ ref: `file:${p}`, text: await Bun.file(p).text() });
const search = (q: string) => recall(need("SEARCH_URL"), need("SEARCH_TOKEN"), q, RECALL_K);
for (const q of a.query ?? []) sources.push(...(await search(q)));

const r = await plan(a.goal, { draft: a["draft-lane"]!, check: a["check-lane"]! }, { ask: gatewayAsk(need("LLM_URL"), need("LLM_CALLER_TOKEN")), search, whole: (d) => wholeDoc(need("SEARCH_URL"), need("SEARCH_TOKEN"), d), extra: sources });
await Bun.write(a.out!, `${JSON.stringify(r, null, 2)}\n`);
const passed = r.verdicts.filter((v) => v.passed).length;
console.error(`propose: packed ${r.sources.length} chunks; checked ${r.verdicts.length} claims, ${passed} passed; ${r.needs.length} asks, ${r.items.length} tickets kept, ${r.held.length} held; wrote ${a.out}`);
process.exit(r.passed ? 0 : 1);
