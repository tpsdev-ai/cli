import { expect, test } from "bun:test";
import { isValidAgentId } from "@tpsdev-ai/agent";
import { assertValidAgentId } from "../src/utils/mail.js";
import { sanitizeIdentifier } from "../src/schema/sanitizer.js";

const VALID = ["a", "kern", "agent_1", "a-b", "A-b_9", "a".repeat(64)];

const INVALID = ["", "-a", "a-", "a--b", "a.b", "a/b", "..", "a b", "a".repeat(65), "é"];

test("isValidAgentId agrees with sanitizeIdentifier on every row", () => {
  for (const id of VALID) expect(isValidAgentId(id)).toBe(sanitizeIdentifier(id) === id && id !== "");
  for (const id of INVALID) expect(isValidAgentId(id)).toBe(sanitizeIdentifier(id) === id && id !== "");
});

test("assertValidAgentId accepts every valid row and refuses every invalid row", () => {
  for (const id of VALID) expect(() => assertValidAgentId(id)).not.toThrow();
  for (const id of INVALID) {
    let message = "";
    try {
      assertValidAgentId(id);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`Invalid agent id: ${id}`);
  }
});
