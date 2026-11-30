import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import { DepkillError, type DepGraph, type GraphNode, type PackageJson } from './types.js';
import { dirSize, readJson } from './util/fs.js';

const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];

/**
 * Explicit lifecycle install scripts, or npm's implicit `node-gyp rebuild` install that it adds
 * when binding.gyp exists, `gypfile` is not false and neither `install` nor `preinstall` is defined.
 */
function hasInstallScript(manifest: PackageJson, hasBindingGyp: boolean): boolean {
  const scripts = manifest.scripts ?? {};
  const defined = (script: string): boolean => typeof scripts[script] === 'string';
  const implicitGyp = hasBindingGyp && manifest.gypfile !== false && !defined('install') && !defined('preinstall');
  return INSTALL_SCRIPTS.some(defined) || implicitGyp;
}

interface DepRef { name: string; optional: boolean; }

/** An installed package's manifest; unreadable or malformed JSON is a DepkillError (exit 2) naming the file. */
function readManifest(dir: string): PackageJson {
  const file = join(dir, 'package.json');
  try {
    return readJson<PackageJson>(file);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new DepkillError(`Cannot read ${file}: ${reason}. Reinstall dependencies (e.g. npm install).`);
  }
}

/**
 * Node-style lookup: `<ancestor>/node_modules/<name>` for every ancestor of `fromDir`
 * (skipping `node_modules` directories themselves). Returns the real directory, or null.
 */
function resolveDep(name: string, fromDir: string): string | null {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (basename(dir) !== 'node_modules') {
      const candidate = join(dir, 'node_modules', ...name.split('/'));
      if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    }
    if (dirname(dir) === dir) return null;
  }
}

/** `dependencies` + `optionalDependencies` (the latter wins, as in npm), deduplicated. */
function runtimeDeps(pkg: PackageJson): DepRef[] {
  const optional = Object.keys(pkg.optionalDependencies ?? {});
  const required = Object.keys(pkg.dependencies ?? {}).filter((name) => !optional.includes(name));
  return [...required.map((name) => ({ name, optional: false })), ...optional.map((name) => ({ name, optional: true }))];
}

/** True when any `*.node` file exists under `dir`, ignoring nested node_modules and symlinks. */
function hasNodeFile(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((entry) => {
    if (entry.name === 'node_modules') return false;
    if (entry.isDirectory()) return hasNodeFile(join(dir, entry.name));
    return entry.isFile() && entry.name.endsWith('.node');
  });
}

function describe(id: string, requestedName: string, dir: string, manifest: PackageJson, deps: string[]): GraphNode {
  const hasBindingGyp = existsSync(join(dir, 'binding.gyp'));
  return {
    id,
    name: manifest.name ?? requestedName,
    version: manifest.version ?? '0.0.0',
    dir,
    sizeBytes: dirSize(dir, (name) => name === 'node_modules'),
    hasInstallScript: hasInstallScript(manifest, hasBindingGyp),
    isNative: hasBindingGyp || manifest.gypfile === true || hasNodeFile(dir),
    deps,
  };
}

/**
 * Installed dependency graph of the project at `root`, read from node_modules.
 * Node ids are real directories relative to the real project root, with `/` separators
 * (e.g. `node_modules/a/node_modules/b`). Dev dependencies of installed packages and
 * peer dependencies are not followed; optional dependencies and root devDependencies that are not
 * installed are skipped. Throws DepkillError (exit 2) when a prod or transitive required dependency
 * cannot be resolved.
 */
export function buildGraph(root: string, pkg: PackageJson): DepGraph {
  const realRoot = realpathSync(root);
  const nodes = new Map<string, GraphNode>();
  const seen = new Set<string>();

  const resolveRefs = (refs: DepRef[], fromDir: string, requiredBy: string): Array<[string, string]> =>
    refs.flatMap(({ name, optional }): Array<[string, string]> => {
      const dir = resolveDep(name, fromDir);
      if (dir !== null) return [[name, visit(name, dir)]];
      if (optional) return [];
      throw new DepkillError(`Cannot find "${name}" (required by ${requiredBy}) in node_modules; run npm install (or your package manager's install).`);
    });

  function visit(requestedName: string, dir: string): string {
    const id = relative(realRoot, dir).split(sep).join('/');
    if (seen.has(id)) return id;
    seen.add(id);
    const manifest = readManifest(dir);
    const label = `${manifest.name ?? requestedName}@${manifest.version ?? '0.0.0'}`;
    const deps = [...new Set(resolveRefs(runtimeDeps(manifest), dir, label).map(([, depId]) => depId))];
    nodes.set(id, describe(id, requestedName, dir, manifest, deps));
    return id;
  }

  const rootLabel = pkg.name ?? 'the project';
  const prod = new Map(resolveRefs(runtimeDeps(pkg), realRoot, rootLabel));
  const devRefs = Object.keys(pkg.devDependencies ?? {})
    .filter((name) => !prod.has(name))
    // Omitted dev installs (e.g. --omit=dev) are not an error: missing dev deps are just absent.
    .map((name) => ({ name, optional: true }));
  const dev = new Map(resolveRefs(devRefs, realRoot, rootLabel));
  return { nodes, direct: { prod, dev } };
}

/** Ids reachable from `starts` (inclusive), in breadth-first order. */
function reachable(graph: DepGraph, starts: string[]): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  const queue = [...starts];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    queue.push(...(graph.nodes.get(id)?.deps ?? []));
  }
  return order;
}

/**
 * Packages that would leave node_modules if direct dependency `name` were removed:
 * everything reachable from it (inclusive) that no other direct dependency (prod or dev) reaches.
 */
export function exclusiveClosure(graph: DepGraph, name: string): GraphNode[] {
  const target = graph.direct.prod.get(name) ?? graph.direct.dev.get(name);
  if (target === undefined) throw new DepkillError(`"${name}" is not a direct dependency of this project.`);
  const otherStarts = [...graph.direct.prod, ...graph.direct.dev]
    .filter(([other]) => other !== name)
    .map(([, id]) => id);
  const shared = new Set(reachable(graph, otherStarts));
  return reachable(graph, [target])
    .filter((id) => !shared.has(id))
    .map((id) => graph.nodes.get(id)!);
}

/** R43: everything direct dependency `name` loads at runtime (inclusive), breadth-first, shared packages included. */
export function dependencyClosure(graph: DepGraph, name: string): GraphNode[] {
  const target = graph.direct.prod.get(name) ?? graph.direct.dev.get(name);
  if (target === undefined) throw new DepkillError(`"${name}" is not a direct dependency of this project.`);
  return reachable(graph, [target]).map((id) => graph.nodes.get(id)!);
}
