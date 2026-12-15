const AGENT_ID_CHARS = /^[A-Za-z0-9_-]+$/;

/**
 * The agent id rule shared by CLI mail validation (`utils/mail.ts`
 * assertValidAgentId), bridge principal files and the deploy-bot scripts:
 * 1-64 characters of `[A-Za-z0-9_-]`, with no leading or trailing `-` and no
 * `--` (cli#1150).
 */
export function isValidAgentId(id: string): boolean {
  return (
    AGENT_ID_CHARS.test(id) &&
    id.length <= 64 &&
    !id.startsWith("-") &&
    !id.endsWith("-") &&
    !id.includes("--")
  );
}
