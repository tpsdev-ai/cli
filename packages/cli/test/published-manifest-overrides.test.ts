/**
 * Published workspace manifests must not declare a dependency floor below the
 * root override (#1118).
 *
 * The root `overrides` only apply inside this workspace; they are not
 * published. A consumer installing the CLI into a project that already holds
 * an older copy of a shared dependency keeps that copy, and the CLI's own
 * range decides whether the older copy satisfies it. A minimum below the
 * override lets the vulnerable release through.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const PACKAGES_DIR = join(REPO_ROOT, "packages");
const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

type Version = [number, number, number];

interface Manifest {
  name?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface RootManifest {
  overrides?: Record<string, string>;
}

/** The lowest version a range can resolve to. Handles the shapes this repo uses
 *  (`8.23.0`, `^8.19.0`, `~1.12.0`); returns null for anything outside them. */
function minimumOf(range: string): Version | null {
  const match = /^\s*[<>=^~]*\s*v?(\d+)\.(\d+)\.(\d+)/.exec(range);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isBelow(a: Version, b: Version): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index];
  }
  return false;
}

describe("published workspace manifests (#1118)", () => {
  test("every declared minimum satisfies the root override", () => {
    const root = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as RootManifest;
    const overrides = root.overrides ?? {};
    const manifests = readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(PACKAGES_DIR, entry.name, "package.json"))
      .filter((path) => existsSync(path))
      .map((path) => ({ path, manifest: JSON.parse(readFileSync(path, "utf8")) as Manifest }))
      .filter(({ manifest }) => manifest.private !== true);

    const offenders: string[] = [];
    for (const { path, manifest } of manifests) {
      const manifestPath = relative(REPO_ROOT, path);
      const name = manifest.name ? `${manifestPath} (${manifest.name})` : manifestPath;
      for (const section of DEPENDENCY_SECTIONS) {
        for (const [dependency, declared] of Object.entries(manifest[section] ?? {})) {
          const override = overrides[dependency];
          if (override === undefined) continue;
          const overrideMinimum = minimumOf(override);
          if (overrideMinimum === null) continue;
          const declaredMinimum = minimumOf(declared);
          if (declaredMinimum === null) {
            offenders.push(`${name}: ${dependency} ${declared} has no comparable minimum (root override ${override})`);
          } else if (isBelow(declaredMinimum, overrideMinimum)) {
            offenders.push(`${name}: ${dependency} ${declared} allows a version below the root override ${override}`);
          }
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
