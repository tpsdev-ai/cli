// cli#975: with no `shell:` written, the npm ci workflow guard makes a
// bash-or-unknown lint classification from the job's `runs-on` and `container`,
// and refuses an unpinned step unless it classifies the shell as bash.
import { describe, expect, it } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNpmCiLockfilesRead, assertNpmCiWorkflowTree } from "./helpers/npm-ci-workflow-guard";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const TRACKED = new Set(["package-lock.json"]);
const WORKFLOW = "workflow-runner-shell-975";
const NO_BASH = /cannot establish the npm ci directory: .*shell/;

function indent(run: string): string {
  return run.split("\n").map((line) => `          ${line}`).join("\n");
}

/** One job, one step. `runsOn`, `container` and `shell` are written only when given. */
function workflow(run: string, opts: { runsOn?: string; container?: string; shell?: string } = {}): string {
  const runsOn = opts.runsOn === undefined ? "" : `    runs-on: ${opts.runsOn}\n`;
  const container = opts.container === undefined ? "" : `    container: ${opts.container}\n`;
  const shell = opts.shell === undefined ? "" : `        shell: ${opts.shell}\n`;
  return `jobs:\n  build:\n${runsOn}${container}    steps:\n      - name: install step\n${shell}        run: |\n${indent(run)}\n`;
}

function matrixWorkflow(oses: string[]): string {
  return `jobs:\n  build:\n    strategy:\n      matrix:\n        os: [${oses.join(", ")}]\n    runs-on: \${{ matrix.os }}\n    steps:\n      - name: install step\n        run: |\n          echo ok\n`;
}

const read = (src: string) => assertNpmCiLockfilesRead(src, TRACKED, WORKFLOW);
const tree = (src: string) => assertNpmCiWorkflowTree(src, TRACKED, REPO, WORKFLOW);

describe("cli#975: the runner's default shell when no shell: is written", () => {
  it("an explicit non-bash shell is still refused", () => {
    expect(() => read(workflow("echo ok", { runsOn: "windows-latest", shell: "pwsh" }))).toThrow(
      /effective shell is pwsh, not the default bash/,
    );
  });

  for (const runsOn of ["ubuntu-latest", "ubuntu-24.04", "macos-latest", "macos-15"]) {
    it(`no shell: on ${runsOn} counts as bash and is accepted`, () => {
      expect(() => read(workflow("echo ok", { runsOn }))).not.toThrow();
      expect(() => tree(workflow("echo ok", { runsOn }))).not.toThrow();
    });
  }

  it("a job with no runs-on counts as bash (GitHub refuses such a job before any step runs)", () => {
    expect(() => read(workflow("echo ok"))).not.toThrow();
  });

  it("no shell: on a Windows runner is refused until shell: bash is set", () => {
    expect(() => read(workflow("echo ok", { runsOn: "windows-latest" }))).toThrow(NO_BASH);
    expect(() => tree(workflow("echo ok", { runsOn: "windows-latest" }))).toThrow(NO_BASH);
    expect(() => read(workflow("echo ok", { runsOn: "windows-latest", shell: "bash" }))).not.toThrow();
  });

  it("no shell: in a container job is refused until shell: bash is set", () => {
    expect(() => read(workflow("echo ok", { runsOn: "ubuntu-latest", container: "alpine:3.20" }))).toThrow(NO_BASH);
    expect(() => read(workflow("echo ok", { runsOn: "ubuntu-latest", container: "alpine:3.20", shell: "bash" }))).not.toThrow();
  });

  it("a matrix runs-on is accepted only when every value is a bash-default runner", () => {
    expect(() => read(matrixWorkflow(["ubuntu-latest", "macos-latest"]))).not.toThrow();
    expect(() => read(matrixWorkflow(["ubuntu-latest", "windows-latest"]))).toThrow(NO_BASH);
  });

  it("a runs-on the guard cannot read statically is refused", () => {
    expect(() => read(workflow("echo ok", { runsOn: "${{ inputs.runner }}" }))).toThrow(NO_BASH);
  });
});

const PINNED_RUN = "bun --no-install scripts/check-npm-pin-release-age.mjs";
const expr = (inner: string) => "${{ " + inner + " }}";

/** `runs-on: ${{ matrix.<key> }}` with a literal axis and/or an `include:` line. */
function matrixRunsOn(key: string, opts: { axis?: string; include?: string } = {}): string {
  const axis = opts.axis === undefined ? "" : `        ${key}: ${opts.axis}\n`;
  const include = opts.include === undefined ? "" : `        include: ${opts.include}\n`;
  return `jobs:\n  build:\n    strategy:\n      matrix:\n${axis}${include}    runs-on: \${{ matrix.${key} }}\n    steps:\n      - name: install step\n        run: |\n          echo ok\n`;
}

/** A literal `matrix.include` YAML list for `runs-on: ${{ matrix.<key> }}`. */
function literalInclude(key: string, labels: string[]): string {
  const entries = labels.map((label) => `          - ${key}: ${label}\n`).join("");
  return `jobs:\n  build:\n    strategy:\n      matrix:\n        include:\n${entries}    runs-on: \${{ matrix.${key} }}\n    steps:\n      - name: install step\n        run: |\n          echo ok\n`;
}

describe("cli#975: the runner shell lint reads only literal runs-on shapes", () => {
  const refused = (src: string) => {
    expect(() => read(src)).toThrow(NO_BASH);
    expect(() => tree(src)).toThrow(NO_BASH);
  };

  it("refuses a literal include with windows-latest through both entry points", () => {
    refused(literalInclude("os", ["windows-latest"]));
  });

  it("refuses a fromJSON include with Windows alongside a direct Ubuntu axis", () => {
    refused(matrixRunsOn("os", {
      axis: "[ubuntu-latest]",
      include: expr("fromJSON('[{\"os\":\"windows-latest\"}]')"),
    }));
  });

  it("refuses a projection after fromJSON", () => {
    refused(matrixRunsOn("os", {
      include: expr("fromJSON('[{\"os\":\"ubuntu-latest\"}]').other"),
    }));
  });

  it("refuses an opaque result branch", () => {
    refused(matrixRunsOn("os", {
      include: expr("github.event_name == 'pull_request' && fromJSON('[{\"os\":\"ubuntu-latest\"}]') || github.event.client_payload.runners"),
    }));
  });

  it("refuses a custom label", () => {
    refused(workflow("echo ok", { runsOn: "ubuntu-custom" }));
  });

  it("accepts macos-15-intel", () => {
    expect(() => read(workflow("echo ok", { runsOn: "macos-15-intel" }))).not.toThrow();
    expect(() => tree(workflow("echo ok", { runsOn: "macos-15-intel" }))).not.toThrow();
  });

  it("accepts smoke.yml's two-literal include shape with Ubuntu only", () => {
    const src = matrixRunsOn("runs-on", {
      include: expr("github.event_name == 'pull_request' && fromJSON('[{\"runs-on\":\"ubuntu-latest\"}]') || fromJSON('[{\"runs-on\":\"ubuntu-latest\"},{\"runs-on\":\"ubuntu-24.04-arm\"}]')"),
    });
    expect(() => read(src)).not.toThrow();
    expect(() => tree(src)).not.toThrow();
  });

  it("refuses Windows in either branch of the two-literal include shape", () => {
    const ubuntu = "fromJSON('[{\"os\":\"ubuntu-latest\"}]')";
    const windows = "fromJSON('[{\"os\":\"windows-latest\"}]')";
    refused(matrixRunsOn("os", { include: expr(`github.event_name == 'pull_request' && ${windows} || ${ubuntu}`) }));
    refused(matrixRunsOn("os", { include: expr(`github.event_name == 'pull_request' && ${ubuntu} || ${windows}`) }));
  });

  it("refuses an opaque || condition before the two literal branches", () => {
    refused(matrixRunsOn("os", {
      include: expr("github.event.client_payload.runners || github.event_name == 'pull_request' && fromJSON('[{\"os\":\"ubuntu-latest\"}]') || fromJSON('[{\"os\":\"ubuntu-latest\"}]')"),
    }));
  });

  it("refuses a fromJSON call inside the condition", () => {
    refused(matrixRunsOn("os", {
      include: expr("contains(fromJSON('[\"push\"]'), github.event_name) && fromJSON('[{\"os\":\"ubuntu-latest\"}]') || fromJSON('[{\"os\":\"ubuntu-latest\"}]')"),
    }));
  });

  it("accepts a standalone fromJSON include with Ubuntu only", () => {
    const src = matrixRunsOn("os", { include: expr("fromJSON('[{\"os\":\"ubuntu-latest\"}]')") });
    expect(() => read(src)).not.toThrow();
    expect(() => tree(src)).not.toThrow();
  });

  it("refuses a matrix or include key that matches the runs-on key only when case is ignored", () => {
    const job = (matrix: string) =>
      `jobs:\n  build:\n    strategy:\n      matrix:\n${matrix}    runs-on: \${{ matrix.os }}\n    steps:\n      - name: install step\n        run: |\n          echo ok\n`;
    refused(job("        include:\n          - os: ubuntu-latest\n          - OS: windows-latest\n"));
    refused(job("        os: [ubuntu-latest]\n        OS: [windows-latest]\n"));
  });

  it("accepts a pinned block on a Windows runner", () => {
    expect(() => read(workflow(PINNED_RUN, { runsOn: "windows-latest" }))).not.toThrow();
    expect(() => tree(workflow(PINNED_RUN, { runsOn: "windows-latest" }))).not.toThrow();
  });

  it("accepts a pinned block in a container job", () => {
    expect(() => read(workflow(PINNED_RUN, { runsOn: "ubuntu-latest", container: "alpine:3.20" }))).not.toThrow();
    expect(() => tree(workflow(PINNED_RUN, { runsOn: "ubuntu-latest", container: "alpine:3.20" }))).not.toThrow();
  });

  it("accepts a pinned block with an unreadable runs-on", () => {
    expect(() => read(workflow(PINNED_RUN, { runsOn: "${{ inputs.runner }}" }))).not.toThrow();
    expect(() => tree(workflow(PINNED_RUN, { runsOn: "${{ inputs.runner }}" }))).not.toThrow();
  });
});
