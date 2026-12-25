import { describe, expect, test } from "bun:test";
import type { Ask, Verdict } from "./check";
import { covers, interleave, plan, readNeeds, refusal, withChecks, type Need, type Ticket } from "./machine";
import { topics } from "./skills";

const goal = "Make sure n8n and its egress rules survive a reboot, with a check";
const plain = "Make sure n8n and its egress rules survive a reboot";
const lanes = { draft: "laptop", check: "3060ti" };
const sources = [
  { ref: "a", text: "Restart n8n with systemctl restart n8n on the host." },
  { ref: "b", text: "The egress fence closes the home network to the container." },
];
const needs: Need[] = [
  { result: "n8n survives a reboot", subject: "n8n", kind: "change" },
  { result: "a check on the egress rules after a reboot", subject: "egress rules", kind: "check" },
];
const claims = [
  { text: "n8n restarts with systemctl", chunk: "C1", quote: "Restart n8n with systemctl restart n8n" },
  { text: "The egress fence closes the home network", chunk: "C2", quote: "egress fence closes the home network" },
];
const start: Ticket = { name: "Start n8n at boot", body: "Enable the n8n unit.", reads: "", fails_when: "", claims: [1] };
const goodCheck: Ticket = { name: "Check the fence", body: "Read the unit after boot.", reads: "systemctl is-active n8n-egress", fails_when: "not active", claims: [2] };

/** A fake gateway. The draft lane answers by which step asks, and the check lane says yes. */
function fake(tickets: Ticket[], review = '{"supported":true,"why":""}') {
  const prompts: Array<{ lane: string; system: string; prompt: string }> = [];
  let written = 0;
  const ask: Ask = async (r) => {
    prompts.push(r);
    const fields = (r.jsonSchema as { properties: Record<string, unknown> }).properties;
    if (r.lane === "3060ti") return { text: r.prompt.includes("Task: ") ? review : '{"supported":true,"why":"stated"}', model: "small" };
    if ("needs" in fields) return { text: JSON.stringify({ needs }), model: "big" };
    if ("title" in fields) return { text: JSON.stringify({ title: "t", summary: "s", risk: "r", rollback: "b", claims }), model: "big" };
    return { text: JSON.stringify(tickets[written++] ?? {}), model: "big" };
  };
  const searched: string[] = [];
  const search = async (q: string) => (searched.push(q), sources);
  return { ask, search, prompts, searched };
}

describe("planning machine", () => {
  test("searches the goal and each ask, and writes one ticket per ask with its skills", async () => {
    const f = fake([start, goodCheck]);
    const r = await plan(plain, lanes, f);
    expect(f.searched).toEqual([plain, needs[0]!.result, needs[1]!.result]);
    expect([r.items.length, r.held.length, r.passed]).toEqual([2, 0, true]);
    expect(r.needs.map((n) => n.met)).toEqual([true, true]);
    expect(r.items[1]!.body).toContain("Reads: systemctl is-active n8n-egress. Fails when: not active.");
    const written = f.prompts.filter((p) => p.prompt.includes("Claims:\n1.") && p.lane === "laptop");
    expect(written.map((p) => [p.system.includes("This required result is a check"), p.system.includes("survives a reboot when")])).toEqual([[false, true], [true, true]]);
  });

  test("a refused ticket is written again with the reason", async () => {
    const f = fake([start, { ...goodCheck, reads: "/healthz" }, goodCheck]);
    const r = await plan(plain, lanes, f);
    expect(r.passed).toBe(true);
    expect(f.prompts.at(-2)!.prompt).toContain('A first try was refused: neither what it reads ("/healthz") nor its failing answer names "egress rules"');
  });

  test("an ask that no ticket meets is named, and the proposal does not pass", async () => {
    const bad = { ...goodCheck, reads: "/healthz" };
    const r = await plan(plain, lanes, fake([start, bad, bad]));
    expect([r.items.length, r.passed]).toEqual([1, false]);
    expect(r.needs.map((n) => n.met)).toEqual([true, false]);
    expect(r.held[0]!.why).toContain("names \"");
  });

  test("the other GPU's no holds a ticket", async () => {
    const r = await plan(plain, lanes, fake([start, start, goodCheck, goodCheck], '{"supported":false,"why":"states a thing no claim does"}'));
    expect(r.held.map((h) => h.why)).toEqual(["states a thing no claim does", "states a thing no claim does"]);
  });

  test("refuses one lane for both jobs, and a goal that asks too much or nothing", async () => {
    expect(plan(goal, { draft: "a", check: "a" }, fake([]))).rejects.toThrow("different lanes");
    expect(() => readNeeds('{"needs":[]}')).toThrow("could not be split");
    expect(() => readNeeds(JSON.stringify({ needs: Array(7).fill(needs[0]) }))).toThrow("at most 6");
  });
});

test("a run past its time limit fails whole", async () => {
  let t = 0;
  const f = fake([start, goodCheck]);
  expect(plan(plain, lanes, { ...f, now: () => (t += 60_000) })).rejects.toThrow("time limit");
});

test("a subject the goal never says is refused", () => {
  expect(() => readNeeds(JSON.stringify({ needs: [{ result: "x", subject: "the", kind: "change" }] }), goal)).toThrow("could not be split");
  expect(() => readNeeds(JSON.stringify({ needs: [{ result: "x", subject: "postgres", kind: "change" }] }), goal)).toThrow("could not be split");
});

describe("gate", () => {
  const verdicts: Verdict[] = claims.map((claim) => ({ claim, passed: true, why: "" }));
  const check = needs[1]!;

  test("holds a check with no read, a repeated read, and a number nothing states", () => {
    expect(refusal(goodCheck, check, verdicts, "", [])).toBeNull();
    expect(refusal({ ...goodCheck, reads: "" }, check, verdicts, "", [])).toContain("what it reads");
    expect(refusal(goodCheck, check, verdicts, "", [goodCheck.reads])).toContain("same thing");
    expect(refusal({ ...goodCheck, reads: "nft list ruleset", fails_when: "the egress rules table is missing" }, check, verdicts, "", [])).toBeNull();
    expect(refusal({ ...goodCheck, reads: "cat /etc/hostname", fails_when: "no rules" }, check, verdicts, "", [])).toContain("names");
    expect(refusal({ ...goodCheck, body: "Run it on 192.168.50.99." }, check, verdicts, "LXC 224", [])).toContain("192");
    expect(refusal({ ...goodCheck, body: "Run it on LXC 224." }, check, verdicts, "LXC 224", [])).toBeNull();
    expect(refusal({ ...goodCheck, body: "Run it on LXC 22." }, check, verdicts, "LXC 224", [])).toContain("22");
    expect(refusal({ ...goodCheck, claims: [7] }, check, verdicts, "", [])).toContain("does not exist");
    expect(refusal({ ...start, name: "x", body: "y" }, needs[0]!, verdicts, "", [])).toContain('does not name "n8n"');
  });
});

test("a goal that asks for a check gets one for each thing it changes", () => {
  const changes: Need[] = [needs[0]!, { result: "egress rules survive a reboot", subject: "egress", kind: "change" }];
  expect(withChecks(goal, changes).map((n) => [n.subject, n.kind])).toEqual([["n8n", "change"], ["egress", "change"], ["n8n", "check"], ["egress", "check"]]);
  expect(withChecks(goal, needs)).toHaveLength(3); // the n8n change had no check; the egress check was there
  expect(withChecks("add a backup job", changes)).toEqual(changes);
});

test("a change ticket that only checks is refused", () => {
  const verdicts: Verdict[] = claims.map((claim) => ({ claim, passed: true, why: "" }));
  expect(refusal({ ...start, body: "Verify the n8n unit is up." }, needs[0]!, verdicts, "", [])).toContain("only checks");
});

test("every search gets a place before any search gets a second", () => {
  const s = (ref: string) => ({ ref, text: ref });
  expect(interleave([[s("a"), s("b"), s("c")], [s("a"), s("d")], [s("e")]]).map((x) => x.ref)).toEqual(["a", "e", "b", "d", "c"]);
});

test("a topic skill loads only when the goal uses one of its words", () => {
  expect(topics("survive a reboot")).toHaveLength(1);
  expect(topics("add a backup job")).toHaveLength(0);
  expect(() => topics("x", ["no front matter"])).toThrow("when:");
});

describe("one task that does two things", () => {
  const item = (subject: string, name: string, body: string) => ({ item: { name, body, claims: [1] }, subject });
  const t = (name: string, body: string) => ({ name, body, reads: "", fails_when: "", claims: [1] });

  test("covers the second need, as in the live run", () => {
    const kept = [item("n8n", "Add systemd unit to LXC 224 to ensure n8n and egress rules survive reboot", "Create a systemd unit on LXC 224 that starts n8n and applies its egress rules at boot, ensuring they are reloaded or reconfigured if the guest is restarted.")];
    const second = t("Ensure n8n and egress rules on LXC 224 survive reboot", "Create a systemd unit on LXC 224 that configures n8n and its egress rules at boot, ensuring they are reloaded or re-applied after each reboot. The unit should be enabled and set to restart on failure. After reboot, verify that n8n is running and that the egress rules are in place by querying the running system (e.g., via a health check or firewall status).");
    expect(covers(second, "egress rules", kept)).toBe(kept[0]);
  });

  test("covers a task whose title sits inside the kept title, as in the second live run", () => {
    const kept = [item("n8n", "Ensure n8n and egress rules survive reboot on LXC 224", "Set `Restart=always` in `n8n.service` and ensure `n8n-egress.service` is enabled and configured to reload rules on boot. Verify that the egress rules are reloaded automatically after reboot by checking the active state of `n8n-egress.service` and confirming that the firewall rules are intact.")];
    const second = t("Ensure egress rules on LXC 224 survive reboot", "Ensure that the egress rules defined by `n8n-egress.service` are reloaded automatically after a reboot. This can be achieved by ensuring that the service is configured to reload its rules upon startup, or by using a systemd service that triggers the rule reload during boot. Additionally, verify that the egress rules are not dependent on transient configurations that may be lost during reboot.");
    expect(covers(second, "egress rules", kept)).toBe(kept[0]);
    expect(covers({ ...second, body: `${second.body} Do it on LXC 225.` }, "egress rules", kept)).toBeUndefined();
    expect(covers({ ...second, name: "Keep egress rules on LXC 224" }, "egress rules", [item("n8n", "Remove n8n egress rules on LXC 224", kept[0]!.item.body)])).toBeUndefined();
  });

  test("does not cover a task for a thing it never names, though the words match", () => {
    const kept = [item("logs", "Move logs", "Move the logs to the new disk and update the mount for them.")];
    expect(covers(t("Move backups", "Move the backups to the new disk and update the mount for them."), "backups", kept)).toBeUndefined();
  });

  test("needs every word of the subject, and both tasks naming both things", () => {
    const egress = [item("egress rules", "Apply the egress rules at boot", "Create a unit that applies the egress rules at boot on the host.")];
    expect(covers(t("Apply the ingress rules at boot", "Create a unit that applies the ingress rules at boot on the host."), "ingress rules", egress)).toBeUndefined();
    const logs = [item("logs", "Move logs", "Move the logs to the new disk. Do not move the backups.")];
    expect(covers(t("Move backups", "Move the backups to the new disk."), "backups", logs)).toBeUndefined();
  });

  test("does not cover different work on the same thing", () => {
    const kept = [item("logs", "Move logs", "Move the logs and backups to the new disk.")];
    expect(covers(t("Encrypt backups", "Encrypt the backups with a key held in Vault before upload."), "backups", kept)).toBeUndefined();
  });
});
