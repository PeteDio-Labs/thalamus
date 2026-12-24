import { expect, test } from "bun:test";
import { SECRETS } from "./secrets";

// Built from parts, so the file holds nothing shaped like a key.
const key = "tskey-" + "auth-kAbc123XYZ789";

test("a Tailscale key inside a log line is a secret", () => {
  expect(SECRETS.some((p) => p.test(`joined with ${key} today`))).toBe(true);
});

test("the word tskey alone is not", () => {
  expect(SECRETS.some((p) => p.test("the tskey- prefix marks a Tailscale key"))).toBe(false);
});
