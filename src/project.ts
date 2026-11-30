import { existsSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

import { DepkillError, type PackageJson, type PackageManager, type ProjectInfo, type TsModule } from './types.js';
import { readJson } from './util/fs.js';

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Nearest directory at or above `start` that contains a package.json, or null. */
function findRoot(start: string): string | null {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

function detectPm(root: string): { pm: PackageManager; lockfile: string | null } {
  const at = (name: string): string | null => (existsSync(join(root, name)) ? join(root, name) : null);
  const pnpm = at('pnpm-lock.yaml');
  if (pnpm) return { pm: 'pnpm', lockfile: pnpm };
  const yarn = at('yarn.lock');
  if (yarn) return { pm: at('.yarnrc.yml') ? 'yarn-berry' : 'yarn', lockfile: yarn };
  return { pm: 'npm', lockfile: at('package-lock.json') ?? at('npm-shrinkwrap.json') };
}

/** The project's own TypeScript (resolved like the project would), or null when unavailable. */
function loadTypescript(root: string): TsModule | null {
  try {
    return createRequire(join(root, 'package.json'))('typescript') as TsModule;
  } catch {
    return null;
  }
}

/**
 * Finds the project that contains `cwd` (nearest package.json walking up) and describes it.
 * `root` is a real path (fs.realpathSync).
 * Throws DepkillError (exit 2) when there is no package.json, the package uses workspaces,
 * or dependencies are not installed.
 */
export function detectProject(cwd: string): ProjectInfo {
  const found = findRoot(cwd);
  if (found === null) throw new DepkillError(`No package.json found in ${resolve(cwd)} or any parent directory.`);
  // Real path, so root and every GraphNode.dir agree (e.g. macOS /var -> /private/var, symlinked checkouts).
  const root = realpathSync(found);
  let pkg: PackageJson;
  try {
    pkg = readJson<PackageJson>(join(root, 'package.json'));
  } catch (error) {
    throw new DepkillError(error instanceof Error ? error.message : String(error));
  }
  if (pkg.workspaces !== undefined) {
    throw new DepkillError(`${join(root, 'package.json')} declares "workspaces"; depkill supports single-package projects only.`);
  }
  if (existsSync(join(root, 'pnpm-workspace.yaml'))) {
    throw new DepkillError(`${join(root, 'pnpm-workspace.yaml')} declares pnpm workspaces; depkill supports single-package projects only.`);
  }
  if (!isDirectory(join(root, 'node_modules'))) {
    throw new DepkillError(`No node_modules in ${root}; install dependencies first (e.g. npm install).`);
  }
  const { pm, lockfile } = detectPm(root);
  return { root, pm, lockfile, pkg, hasTsconfig: existsSync(join(root, 'tsconfig.json')), ts: loadTypescript(root) };
}
