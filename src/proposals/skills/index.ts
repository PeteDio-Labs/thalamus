/**
 * The skill each step of the planning machine loads. A skill is one markdown file: its body is added to the
 * step's system prompt. To teach the planner a new topic, add a file under `topics/` with a `when:` line of
 * words, and list it in `TOPICS`. A topic loads only when the goal uses one of its words.
 */
import check from "./check.md" with { type: "text" };
import facts from "./facts.md" with { type: "text" };
import frame from "./frame.md" with { type: "text" };
import judge from "./judge.md" with { type: "text" };
import review from "./review.md" with { type: "text" };
import ticket from "./ticket.md" with { type: "text" };
import reboot from "./topics/reboot.md" with { type: "text" };

export const STEP = { frame: frame.trim(), facts: facts.trim(), judge: judge.trim(), ticket: ticket.trim(), check: check.trim(), review: review.trim() };

export const TOPICS = [reboot];

/** The bodies of the topic files whose words the goal uses. A file with no `when:` line is an error. */
export function topics(goal: string, files: readonly string[] = TOPICS): string[] {
  return files.flatMap((f) => {
    const m = /^---\nwhen: (.+)\n---\n([\s\S]+)$/.exec(f.trim());
    if (!m) throw new Error("a topic skill needs a when: line");
    const used = m[1]!.split(",").some((w) => new RegExp(`\\b${w.trim()}`, "i").test(goal));
    return used ? [m[2]!.trim()] : [];
  });
}
