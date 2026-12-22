/**
 * `bun run draft-patch -- --root <repo> --file <path> --ticket "..."`. Writes the edited files into the
 * repository's working tree only when the second GPU accepts them. Run the repo's tests yourself: this
 * command runs nothing the model wrote. Exit 1 means refused and nothing changed.
 */
import { parseArgs } from "node:util";
import { gatewayAsk } from "./gateway-ask";
import { draftPatch, insideRoot } from "./patch";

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
for (const p of a.file) files[p] = await Bun.file(insideRoot(a.root!, p)).text();
try {
  const r = await draftPatch(a.ticket, files, { draft: a["draft-lane"]!, check: a["check-lane"]! }, gatewayAsk(need("LLM_URL"), need("LLM_CALLER_TOKEN")));
  if (r.ok) for (const [p, text] of Object.entries(r.changed)) await Bun.write(insideRoot(a.root!, p), text);
  console.error(`draft-patch: read ${a.file.length} files; ${r.edits.length} edits, ${r.ok ? "accepted and written" : "refused, nothing written"}: ${r.why.slice(0, 300)}`);
  process.exit(r.ok ? 0 : 1);
} catch (e) {
  console.error(`draft-patch: nothing written: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
