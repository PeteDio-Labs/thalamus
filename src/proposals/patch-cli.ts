/**
 * `bun run draft-patch -- --root <repo> --file <path> --ticket "..."`. Writes the edited files into the
 * repository's working tree only when the second GPU accepts them. Read the diff before you run the
 * repo's tests, because tests run the code. This command runs nothing the model wrote. Exit 1 means refused and nothing changed.
 */
import { parseArgs } from "node:util";
import { gatewayAsk } from "./gateway-ask";
import { draftPatch, insideRoot, writeUnchanged } from "./patch";

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`draft-patch: ${name} is not set`);
    process.exit(2);
  }
  return v;
}

const { values: a } = parseArgs({
  options: {
    root: { type: "string", default: "." },
    file: { type: "string", multiple: true },
    ticket: { type: "string" },
    "draft-lane": { type: "string", default: "laptop" },
    "check-lane": { type: "string", default: "3060ti" },
  },
});
if (!a.ticket || !a.file?.length) {
  console.error("draft-patch: --ticket and at least one --file are required");
  process.exit(2);
}

const files: Record<string, string> = {};
try {
  const seen = new Set<string>();
  for (const p of a.file) {
    const full = insideRoot(a.root!, p);
    if (seen.has(full)) throw new Error(`${p} is named twice`);
    seen.add(full);
    files[p] = await Bun.file(full).text();
    if (files[p]!.includes("\uFFFD")) throw new Error(`${p} is not UTF-8 text`);
  }
  const r = await draftPatch(a.ticket, files, { draft: a["draft-lane"]!, check: a["check-lane"]! }, gatewayAsk(need("LLM_URL"), need("LLM_CALLER_TOKEN")));
  if (r.ok) await writeUnchanged(a.root!, files, r.changed);
  console.error(`draft-patch: read ${a.file.length} files; ${r.edits.length} edits, ${r.ok ? "accepted and written" : "refused, nothing written"}: ${r.why.slice(0, 300)}`);
  process.exit(r.ok ? 0 : 1);
} catch (e) {
  console.error(`draft-patch: nothing written: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
