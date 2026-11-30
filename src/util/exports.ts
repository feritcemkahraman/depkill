import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Conditions Node's ESM loader matches for `import` (plus `default`). */
export const IMPORT_CONDITIONS: ReadonlySet<string> = new Set(['node', 'import', 'default']);
/** Conditions for locating type declarations. */
export const TYPES_CONDITIONS: ReadonlySet<string> = new Set(['types', 'typings']);

type ExportsMap = Record<string, unknown>;

/** `exports` sugar (a string, array, or conditions object) means the `"."` entry only. */
function normalize(field: unknown): ExportsMap | null {
  if (typeof field === 'string' || Array.isArray(field)) return { '.': field };
  if (field === null || typeof field !== 'object') return null;
  const keys = Object.keys(field);
  return keys.some((key) => key.startsWith('.')) ? (field as ExportsMap) : { '.': field };
}

/** A package-relative target (`./x.js`) without `..` or `node_modules` segments, else null. */
function safeTarget(target: string, match: string | null): string | null {
  if (!target.startsWith('./')) return null;
  const resolved = match === null ? target : target.replaceAll('*', match);
  const segments = resolved.split(/[\\/]/);
  return segments.includes('..') || segments.includes('node_modules') ? null : resolved;
}

function resolveTarget(target: unknown, conditions: ReadonlySet<string>, match: string | null): string | null {
  if (typeof target === 'string') return safeTarget(target, match);
  if (Array.isArray(target)) {
    for (const candidate of target) {
      const resolved = resolveTarget(candidate, conditions, match);
      if (resolved !== null) return resolved;
    }
    return null;
  }
  if (target !== null && typeof target === 'object') {
    // Object key order decides, as in Node: the first matching condition wins.
    for (const [condition, value] of Object.entries(target)) {
      if (!conditions.has(condition)) continue;
      const resolved = resolveTarget(value, conditions, match);
      if (resolved !== null) return resolved;
    }
  }
  return null;
}

/**
 * Package-relative target (`./dist/x.mjs`) of `key` (`"."` or `"./sub"`) in a package.json `exports` field
 * under `conditions`, or null when not exported. Supports exact keys and single-`*` patterns (longest prefix wins).
 */
export function resolveExports(field: unknown, key: string, conditions: ReadonlySet<string>): string | null {
  const map = normalize(field);
  if (map === null) return null;
  if (Object.hasOwn(map, key) && !key.includes('*')) return resolveTarget(map[key], conditions, null);
  let best: { key: string; prefix: number; match: string } | null = null;
  for (const pattern of Object.keys(map)) {
    const star = pattern.indexOf('*');
    if (star === -1 || star !== pattern.lastIndexOf('*')) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (key.length < pattern.length - 1 || !key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    if (best === null || prefix.length > best.prefix) {
      best = { key: pattern, prefix: prefix.length, match: key.slice(prefix.length, key.length - suffix.length) };
    }
  }
  return best === null ? null : resolveTarget(map[best.key], conditions, best.match);
}

/**
 * Directory of installed package `name` as Node would find it from `fromDir`
 * (`<ancestor>/node_modules/<name>`, skipping `node_modules` directories themselves), or null.
 */
export function findPackageDir(name: string, fromDir: string): string | null {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (basename(dir) !== 'node_modules') {
      const candidate = join(dir, 'node_modules', ...name.split('/'));
      if (existsSync(join(candidate, 'package.json'))) return candidate;
    }
    if (dirname(dir) === dir) return null;
  }
}
