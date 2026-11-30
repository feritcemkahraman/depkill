import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DepkillError } from '../types.js';

const STATE_DIR_NAME = '.depkill';
// Uppercase letters are allowed: legacy npm names such as `JSONStream` still exist.
const PACKAGE_NAME = /^(@[A-Za-z0-9-~][A-Za-z0-9-._~]*\/)?[A-Za-z0-9-~][A-Za-z0-9-._~]*$/;

function isValidPackageName(name: string): boolean {
  return name !== '.' && name !== '..' && !name.includes('\\')
    && !name.split('/').includes('..') && PACKAGE_NAME.test(name);
}

/**
 * Filesystem-safe package name: `@scope/name` -> `@scope__name`.
 * Throws DepkillError (exit 2) for anything that is not a valid npm name, so it cannot escape `.depkill/`.
 */
export function pkgSafe(name: string): string {
  if (!isValidPackageName(name)) throw new DepkillError(`Invalid package name: ${JSON.stringify(name)}`);
  return name.replaceAll('/', '__');
}

/** `<root>/.depkill`, or `<root>/.depkill/<pkg-safe>` when a package is given. */
export function stateDir(root: string, pkg?: string): string {
  return pkg === undefined ? join(root, STATE_DIR_NAME) : join(root, STATE_DIR_NAME, pkgSafe(pkg));
}

export function readJson<T>(p: string): T {
  const text = readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${p}: ${reason}`, { cause: error });
  }
}

/** Writes 2-space indented JSON with a trailing newline, creating parent directories. */
export function writeJson(p: string, v: unknown): void {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
}

/**
 * Total size in bytes of regular files under `dir`, recursively.
 * Symlinks are not followed; entries whose name matches `skip` are ignored.
 * A missing directory has size 0.
 */
export function dirSize(dir: string, skip: (name: string) => boolean = () => false): number {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  return entries
    .filter((entry) => !skip(entry.name))
    .reduce((total, entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return total + dirSize(full, skip);
      if (entry.isFile()) return total + lstatSync(full).size;
      return total;
    }, 0);
}
