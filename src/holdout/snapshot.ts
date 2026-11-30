// R43: `record` keeps a runnable copy of the original package and its whole dependency closure under
// `.depkill/<pkg-safe>/runtime/`, so `gate` can run the ORIGINAL on fresh holdout inputs after the package was removed.
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildGraph, dependencyClosure } from '../graph.js';
import { DepkillError, type DepGraph, type GraphNode, type ProjectInfo } from '../types.js';

/** Cap on the bytes copied into the runtime snapshot (every placement counted). */
export const RUNTIME_LIMIT_BYTES = 50 * 1024 * 1024;
/** Placements beyond this mean a pathological layout (dependency cycles with conflicting versions). */
const MAX_PLACEMENTS = 5000;
const NODE_MODULES = 'node_modules';

export type RuntimeSnapshot = { available: true } | { available: false; reason: string };

/** The name a package is installed (and required) under: the folder after the last `node_modules/` of its id. */
export function installedName(node: GraphNode): string {
  const at = node.id.lastIndexOf(`${NODE_MODULES}/`);
  return at === -1 ? node.name : node.id.slice(at + NODE_MODULES.length + 1);
}

const parentOf = (dir: string): string | null => (dir === '' ? null : dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '');
const lastSegment = (dir: string): string => dir.slice(dir.lastIndexOf('/') + 1);

/**
 * Where each closure package goes, relative to the runtime dir (`/` separators): flat `node_modules/<name>` by
 * default; when a dependent would resolve a different version of a name, a copy is nested under that dependent's own
 * `node_modules`. Simulates Node's lookup (`<dir>/node_modules/<name>` for every ancestor that is not itself a
 * `node_modules` folder), so the layout loads the same versions. Returns [dir, node] pairs in placement order.
 */
export function planRuntimeLayout(graph: DepGraph, start: GraphNode): Array<[string, GraphNode]> {
  const placed = new Map<string, GraphNode>();
  const order: Array<[string, GraphNode]> = [];
  const place = (dir: string, node: GraphNode): void => {
    if (placed.size >= MAX_PLACEMENTS) throw new DepkillError(`more than ${MAX_PLACEMENTS} package copies needed`);
    placed.set(dir, node);
    order.push([dir, node]);
  };
  const lookup = (from: string, name: string): GraphNode | undefined => {
    for (let dir: string | null = from; dir !== null; dir = parentOf(dir)) {
      if (lastSegment(dir) === NODE_MODULES) continue;
      const found = placed.get(dir === '' ? `${NODE_MODULES}/${name}` : `${dir}/${NODE_MODULES}/${name}`);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  place(`${NODE_MODULES}/${installedName(start)}`, start);
  for (let i = 0; i < order.length; i++) {
    const [dir, node] = order[i]!;
    for (const depId of node.deps) {
      const dep = graph.nodes.get(depId);
      if (dep === undefined) continue;
      const name = installedName(dep);
      const found = lookup(dir, name);
      if (found === dep) continue;
      place(found === undefined ? `${NODE_MODULES}/${name}` : `${dir}/${NODE_MODULES}/${name}`, dep);
    }
  }
  return order;
}

/** Copies the regular files of `src` into `dest`, recursively, skipping `node_modules` folders and symlinks. */
function copyPackage(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name !== NODE_MODULES) copyPackage(join(src, entry.name), join(dest, entry.name));
    } else if (entry.isFile()) {
      copyFileSync(join(src, entry.name), join(dest, entry.name));
    }
  }
}

function unavailable(reason: string): RuntimeSnapshot {
  return { available: false, reason };
}

/**
 * Writes `dest` (replacing it): `package.json` `{ "name": "depkill-holdout", "private": true }` plus `node_modules/`
 * holding `pkg` and its full runtime closure. Not available (nothing written) when the closure cannot be read, holds
 * a native addon, or exceeds 50 MB.
 */
export function snapshotRuntime(project: ProjectInfo, pkg: string, dest: string, limitBytes = RUNTIME_LIMIT_BYTES): RuntimeSnapshot {
  rmSync(dest, { recursive: true, force: true });
  let layout: Array<[string, GraphNode]>;
  try {
    const graph = buildGraph(project.root, project.pkg);
    const closure = dependencyClosure(graph, pkg);
    const native = closure.filter((node) => node.isNative).map((node) => `${node.name}@${node.version}`);
    if (native.length > 0) return unavailable(`native addon in the dependency closure (${native.join(', ')})`);
    layout = planRuntimeLayout(graph, closure[0]!);
  } catch (error) {
    if (!(error instanceof DepkillError)) throw error;
    return unavailable(`cannot snapshot the dependency closure: ${error.message}`);
  }
  const bytes = layout.reduce((total, [, node]) => total + node.sizeBytes, 0);
  if (bytes > limitBytes) {
    const mb = (n: number): string => (n / 1024 / 1024).toFixed(1);
    return unavailable(`dependency closure is ${mb(bytes)} MB (limit ${mb(limitBytes)} MB)`);
  }
  try {
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, 'package.json'), `${JSON.stringify({ name: 'depkill-holdout', private: true }, null, 2)}\n`);
    for (const [dir, node] of layout) copyPackage(node.dir, join(dest, ...dir.split('/')));
  } catch (error) {
    rmSync(dest, { recursive: true, force: true });
    return unavailable(`cannot copy the dependency closure: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { available: true };
}
