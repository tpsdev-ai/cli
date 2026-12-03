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

interface ManifestEntry {
  path: string;
  manifest: Manifest;
}

/** Accepts X.Y.Z, =X.Y.Z, >=X.Y.Z, ^X.Y.Z or ~X.Y.Z, with an optional v,
 *  optional whitespace between the operator and the version, and surrounding
 *  whitespace. Returns null for any other shape. */
function minimumOf(range: unknown): Version | null {
  if (typeof range !== "string") return null;
  const match = /^\s*(?:>=|=|\^|~)?\s*v?(\d+)\.(\d+)\.(\d+)\s*$/.exec(range);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isBelow(a: Version, b: Version): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index];
  }
  return false;
}

/** Offenders for declared ranges a reader cannot compare, or that resolve
 *  below the root override. Unreadable ranges and overrides are offenders, not
 *  skips. */
function overrideOffenders(
  manifests: ReadonlyArray<ManifestEntry>,
  overrides: Record<string, unknown>,
): string[] {
  const offenders: string[] = [];
  for (const { path, manifest } of manifests) {
    if (manifest.private === true) continue;
    const name = manifest.name ? `${path} (${manifest.name})` : path;
    for (const section of DEPENDENCY_SECTIONS) {
      for (const [dependency, declared] of Object.entries(manifest[section] ?? {})) {
        const override = overrides[dependency];
        if (override === undefined) continue;
        const overrideMinimum = minimumOf(override);
        if (overrideMinimum === null) {
          offenders.push(
            `${dependency} root override ${JSON.stringify(override)} has no comparable minimum`,
          );
          continue;
        }
        const declaredMinimum = minimumOf(declared);
        if (declaredMinimum === null) {
          offenders.push(
            `${name}: ${dependency} range ${JSON.stringify(declared)} has no comparable minimum`,
          );
        } else if (isBelow(declaredMinimum, overrideMinimum)) {
          offenders.push(
            `${name}: ${dependency} ${declared} allows a version below the root override ${override}`,
          );
        }
      }
    }
  }
  return offenders;
}

function manifestWith(dependency: string, range: unknown): ManifestEntry {
  return {
    path: "packages/package-a/package.json",
    manifest: { name: "package-a", dependencies: { [dependency]: range as string } },
  };
}

describe("overrideOffenders helper (#1118)", () => {
  const override = { "dep-a": "8.23.0" };

  for (const range of [
    "^8.19.0",
    "<8.23.0",
    "<=8.23.0",
    "^8.23.0 || ^8.19.0",
    "8.23.0-alpha.1",
    "*",
  ]) {
    test(`flags manifest range ${range}`, () => {
      expect(overrideOffenders([manifestWith("dep-a", range)], override)).toHaveLength(1);
    });
  }

  for (const range of ["^8.23.0", "8.23.0", ">=8.23.0", "v8.23.0", "=8.23.0", "~8.23.0", " ^8.23.0 ", ">= 8.23.0"]) {
    test(`accepts manifest range ${range}`, () => {
      expect(overrideOffenders([manifestWith("dep-a", range)], override)).toEqual([]);
    });
  }

  test("skips a private manifest", () => {
    const entry: ManifestEntry = {
      path: "packages/private-pkg/package.json",
      manifest: { name: "private-pkg", private: true, dependencies: { "dep-a": "^8.19.0" } },
    };
    expect(overrideOffenders([entry], override)).toEqual([]);
  });

  test("flags the same manifest once it is published", () => {
    const entry: ManifestEntry = {
      path: "packages/private-pkg/package.json",
      manifest: { name: "private-pkg", dependencies: { "dep-a": "^8.19.0" } },
    };
    expect(overrideOffenders([entry], override)).toHaveLength(1);
  });

  test("flags a root override with no comparable minimum", () => {
    const offenders = overrideOffenders([manifestWith("dep-a", "^8.23.0")], { "dep-a": "^8" });
    expect(offenders).toHaveLength(1);
    expect(offenders[0]).toContain("root override");
  });

  test("flags a non-string root override", () => {
    const offenders = overrideOffenders([manifestWith("dep-a", "^8.23.0")], { "dep-a": 8 });
    expect(offenders).toHaveLength(1);
    expect(offenders[0]).toContain("root override");
  });
});

describe("published workspace manifests (#1118)", () => {
  test("every declared minimum satisfies the root override", () => {
    const root = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as RootManifest;
    const overrides = root.overrides ?? {};
    const manifests = readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(PACKAGES_DIR, entry.name, "package.json"))
      .filter((path) => existsSync(path))
      .map(
        (path): ManifestEntry => ({
          path: relative(REPO_ROOT, path),
          manifest: JSON.parse(readFileSync(path, "utf8")) as Manifest,
        }),
      );

    const published = manifests.filter(({ manifest }) => manifest.private !== true);
    expect(published.length).toBeGreaterThan(0);
    expect(overrideOffenders(manifests, overrides)).toEqual([]);
  });
});
