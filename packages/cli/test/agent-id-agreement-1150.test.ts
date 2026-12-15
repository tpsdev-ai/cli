import { expect, test } from "bun:test";
import { isValidAgentId } from "@tpsdev-ai/agent";
import { sanitizeIdentifier } from "../src/schema/sanitizer.js";

const ROWS = [
  "a",
  "kern",
  "agent_1",
  "a-b",
  "A-b_9",
  "a".repeat(64),
  "",
  "-a",
  "a-",
  "a--b",
  "a.b",
  "a/b",
  "..",
  "a b",
  "a".repeat(65),
  "é",
];

test("isValidAgentId agrees with sanitizeIdentifier on every row", () => {
  for (const id of ROWS) {
    expect(isValidAgentId(id)).toBe(sanitizeIdentifier(id) === id && id !== "");
  }
});
