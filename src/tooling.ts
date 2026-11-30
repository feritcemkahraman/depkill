import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PackageJson, ProjectInfo } from './types.js';
import { readJson } from './util/fs.js';

/**
 * Conservative "is this un-imported dependency still used?" checks (ruling R21): a package nobody imports may
 * still be type definitions, a CLI run from package.json scripts, or a plugin named in tooling config.
 */

const ROOT_CONFIG_FILES = [
  /\.config\.(?:js|cjs|mjs|ts|cts|mts|json)$/i,
  /^\..+rc$/i,
  /^\..+rc\.(?:js|cjs|mjs|json|yaml|yml)$/i,
  /^tsconfig.*\.json$/i,
];
const DEPENDENCY_KEYS = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'scripts']);
const WORD_CHAR = '[A-Za-z0-9_@~$-]';

function isConfigName(fileName: string): boolean {
  return ROOT_CONFIG_FILES.some((pattern) => pattern.test(fileName));
}

/** True for a root-level tooling config file, given a project-relative `/`-separated path (UsageSite.file). */
export function isRootConfigFile(relPath: string): boolean {
  return !relPath.includes('/') && isConfigName(relPath);
}

export interface ToolingContext {
  scripts: string[];
  /** Root config file contents plus root package.json top-level values other than dependency lists and scripts. */
  configTexts: string[];
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Scripts and tooling config of the project root, read once per scan. Unreadable files are ignored. */
export function loadToolingContext(project: ProjectInfo): ToolingContext {
  let names: string[] = [];
  try {
    names = readdirSync(project.root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isConfigName(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    // no readable root listing: no config files
  }
  const pkg = project.pkg as PackageJson & Record<string, unknown>;
  const pkgValues = Object.entries(pkg)
    .filter(([key]) => !DEPENDENCY_KEYS.has(key))
    .map(([, value]) => JSON.stringify(value) ?? '');
  return {
    scripts: Object.values(pkg.scripts ?? {}).filter((value): value is string => typeof value === 'string'),
    configTexts: [...names.map((name) => readText(join(project.root, name))).filter((t): t is string => t !== null), ...pkgValues],
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `word` delimited by non-name characters (so `clt` matches `clt .` and `npx clt`, not `cltx` or `clt-extra`). */
function containsWord(text: string, word: string): boolean {
  return new RegExp(`(?<!${WORD_CHAR})${escapeRegExp(word)}(?!${WORD_CHAR})`).test(text);
}

/** Bin names a package installs: a string bin is named after the package (without scope), an object bin by its keys. */
function binNames(name: string, dir: string): string[] {
  let manifest: PackageJson;
  try {
    manifest = readJson<PackageJson>(join(dir, 'package.json'));
  } catch {
    return [];
  }
  if (typeof manifest.bin === 'string') return [name.split('/').pop()!];
  if (typeof manifest.bin === 'object' && manifest.bin !== null) return Object.keys(manifest.bin);
  return [];
}

/**
 * Why a dependency with no import sites must not be called unused, or null when it really looks unused.
 * `dir` is the installed package directory.
 */
export function toolingReason(context: ToolingContext, name: string, dir: string): string | null {
  if (name.startsWith('@types/')) return 'type definitions, not runtime code';
  const words = [name, ...binNames(name, dir)];
  if (context.scripts.some((script) => words.some((word) => containsWord(script, word)))) {
    return 'used as a CLI in package.json scripts';
  }
  if (context.configTexts.some((text) => text.includes(name))) return 'referenced from tooling config';
  return null;
}
