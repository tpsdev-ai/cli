import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

type Workflow = {
  jobs: Record<string, { if?: unknown; "continue-on-error"?: unknown; steps: Array<Record<string, unknown>> }>;
};

function auditJob(file: string) {
  const workflow = Bun.YAML.parse(readFileSync(join(ROOT, file), "utf8")) as Workflow;
  return workflow.jobs.audit;
}

describe("root dependency audit (cli#390)", () => {
  it("`bun run audit` runs the audit script without CI's --ci flag, which both audit jobs pass", () => {
    expect(pkg.scripts.audit).toBe("bun scripts/audit-lockfiles.mjs");
    for (const file of [".github/workflows/test.yml", ".github/workflows/dependency-audit.yml"]) {
      const job = auditJob(file);
      expect(job).toBeDefined();
      expect(job.if).toBeUndefined();
      expect(job["continue-on-error"]).toBeUndefined();
      const steps = job.steps.filter((s) => s.run === "bun scripts/audit-lockfiles.mjs --ci");
      expect(steps).toHaveLength(1);
      expect(steps[0].if).toBeUndefined();
      expect(steps[0]["continue-on-error"]).toBeUndefined();
    }
  });

  it("every override of a root direct dependency has the identical spec", () => {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const mismatched = Object.entries(pkg.overrides ?? {})
      .filter(([name, spec]) => name in deps && deps[name] !== spec)
      .map(([name, spec]) => `${name}: dependency ${deps[name]} vs override ${spec}`);
    expect(mismatched).toEqual([]);
  });
});
