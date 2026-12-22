/**
 * Runs the proposal pipeline by hand: `bun run propose -- --goal "..." --query "..." [--prom <promql>] [--file path]`.
 * Writes the result as JSON and files nothing. Exits 1 when no ticket survives the fact check.
 */
import { parseArgs } from "node:util";
import { propose } from "./check";
import { gatewayAsk } from "./gateway-ask";
import { pack, prometheus, recall, type Source } from "./pack";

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
for (const q of a.query ?? [a.goal]) sources.push(...(await recall(need("SEARCH_URL"), need("SEARCH_TOKEN"), q, 6)));

const { chunks, dropped } = pack(sources);
console.error(`propose: read ${sources.length} sources; packed ${chunks.length} chunks, dropped ${dropped}`);
const r = await propose(a.goal, chunks, { draft: a["draft-lane"]!, check: a["check-lane"]! }, gatewayAsk(need("LLM_URL"), need("LLM_CALLER_TOKEN")));
await Bun.write(a.out!, `${JSON.stringify({ ...r, sources: chunks.map(({ id, ref }) => ({ id, ref })) }, null, 2)}\n`);
const passed = r.verdicts.filter((v) => v.passed).length;
console.error(`propose: checked ${r.verdicts.length} claims, ${passed} passed; ${r.items.length} tickets kept, ${r.held.length} held; wrote ${a.out}`);
process.exit(r.passed ? 0 : 1);
