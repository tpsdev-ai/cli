import { expect, test } from "bun:test";
import { isValidAgentId } from "../src/lib/agent-id.js";

const VALID: [string, string][] = [
  ["single char", "a"],
  ["word", "kern"],
  ["underscore", "agent_1"],
  ["hyphen", "a-b"],
  ["mixed", "A-b_9"],
  ["64 chars", "a".repeat(64)],
];

const INVALID: [string, string][] = [
  ["empty", ""],
  ["leading hyphen", "-a"],
  ["trailing hyphen", "a-"],
  ["double hyphen", "a--b"],
  ["dot", "a.b"],
  ["slash", "a/b"],
  ["dots only", ".."],
  ["space", "a b"],
  ["65 chars", "a".repeat(65)],
  ["non-ascii", "é"],
];

for (const [label, id] of VALID) {
  test(`agent id ${label} is valid`, () => {
    expect(isValidAgentId(id)).toBe(true);
  });
}

for (const [label, id] of INVALID) {
  test(`agent id ${label} is invalid`, () => {
    expect(isValidAgentId(id)).toBe(false);
  });
}
