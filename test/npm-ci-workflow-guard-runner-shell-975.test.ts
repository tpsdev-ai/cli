// cli#975: with no `shell:` written, the npm ci workflow guard works out the
// runner's default shell from the job's `runs-on` and `container`, and refuses
// an unpinned step unless that default is bash.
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
