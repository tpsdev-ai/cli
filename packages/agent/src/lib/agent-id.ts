const AGENT_ID_CHARS = /^[A-Za-z0-9_-]+$/;

/**
 * The one agent id shape: 1-64 characters of `[A-Za-z0-9_-]`, with no leading
 * or trailing `-` and no `--`. This is the rule the mail store applies to a
 * recipient id (cli#1150).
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
