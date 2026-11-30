import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

import { DepkillError, type ProjectInfo, type UsageSite } from './types.js';
import type { RawImport, Wanted } from './usage/common.js';
import { collectWithFallback } from './usage/fallback.js';
import { collectWithTs } from './usage/ts.js';

const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.cts', '.mts', '.tsx']);
const SFC_EXTENSIONS = new Set(['.vue', '.svelte', '.astro']);
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', '.depkill', 'coverage']);
const DECLARATION_FILE = /\.d\.[cm]?ts$/i;

/** Absolute paths of the project's own source files, sorted. Skips build output, deps and dot-folders. */
export function listSourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if ((SOURCE_EXTENSIONS.has(ext) || SFC_EXTENSIONS.has(ext)) && !DECLARATION_FILE.test(entry.name)) files.push(full);
      }
    }
  };
  walk(root);
  return files.sort();
}

/**
 * Package and subpath a bare specifier refers to: `@scope/name/rest` -> `@scope/name` + `/rest`,
 * `name/rest` -> `name` + `/rest`. Null for relative/absolute paths, `#imports` and scheme specifiers
 * (`node:fs`, `file:`, `C:\`). Bare builtin names (`events`, `util`) are NOT excluded: npm packages share
 * them, and scanUsage only reports packages it was asked for.
 */
export function parseSpecifier(specifier: string): { pkg: string; subpath: string } | null {
  if (specifier === '' || /^[./\\#]/.test(specifier) || /^[a-z][a-z\d+.-]*:/i.test(specifier)) return null;
  const parts = specifier.split('/');
  const nameParts = specifier.startsWith('@') ? 2 : 1;
  if (parts.length < nameParts || parts.slice(0, nameParts).includes('')) return null;
  const rest = parts.slice(nameParts).join('/');
  return { pkg: parts.slice(0, nameParts).join('/'), subpath: rest === '' ? '' : `/${rest}` };
}

function readSource(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new DepkillError(`Cannot read source file ${file}: ${reason}`);
  }
}

/** TS AST when available (except SFCs); the regex scanner otherwise, or when TS fails on this file. */
function collectImports(project: ProjectInfo, file: string, text: string, wanted: Wanted): RawImport[] {
  if (project.ts && !SFC_EXTENSIONS.has(extname(file).toLowerCase())) {
    try {
      return collectWithTs(project.ts, file, text, wanted);
    } catch {
      // fall through to the regex scanner
    }
  }
  return collectWithFallback(text, wanted);
}

/** Relative import/require specifiers (`./…`, `../…`) in `file`. Used by `gate` for `wired` and `ships`. */
export function collectRelativeImports(project: ProjectInfo, file: string, text: string): string[] {
  return collectImports(project, file, text, (s) => s.startsWith('./') || s.startsWith('../')).map((imp) => imp.specifier);
}

/**
 * Every place the project imports one of `pkgNames` (import, require, dynamic import, re-export),
 * with the export ids used there (`<subpath>#<name>`). Uses the project's TypeScript when available,
 * a regex fallback otherwise. Sorted by file (relative, `/`-separated) then line.
 */
export function scanUsage(project: ProjectInfo, pkgNames: Set<string>): UsageSite[] {
  if (pkgNames.size === 0) return [];
  const wanted = (specifier: string): boolean => {
    const parsed = parseSpecifier(specifier);
    return parsed !== null && pkgNames.has(parsed.pkg);
  };
  const sites: UsageSite[] = [];
  for (const file of listSourceFiles(project.root)) {
    const text = readSource(file);
    if (![...pkgNames].some((name) => text.includes(name))) continue; // cheap pre-filter
    const imports = collectImports(project, file, text, wanted);
    const rel = relative(project.root, file).split(sep).join('/');
    for (const { line, specifier, names } of imports) {
      const { pkg, subpath } = parseSpecifier(specifier)!;
      const exportIds = [...new Set(names.map((name) => `${subpath}#${name}`))].sort();
      sites.push({ file: rel, line, specifier, pkg, exportIds });
    }
  }
  return sites.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
}
