import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

import { collectInputs } from './inputs.js';
import { exportName } from './runtime/protocol.js';
import { snapshotRuntime } from './holdout/snapshot.js';
import { probeExports, runCases, type ChildTarget, type ExportKind } from './runner.js';
import { DepkillError, type Case, type CaseSource, type PackageJson, type ProjectInfo } from './types.js';
import { findPackageDir } from './util/exports.js';
import { pkgSafe, readJson, stateDir, writeJson } from './util/fs.js';
import { scanUsage } from './usage.js';

const ORIGINAL_LIMIT_BYTES = 2 * 1024 * 1024;
const SNAPSHOT_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);

export interface RecordOptions {
  /** Cap on type-generated cases per export. */
  maxGenerated: number;
  /** Per-execution timeout passed to runCases. */
  caseTimeoutMs?: number;
  /** Human-readable progress output. Default: stdout. */
  log?: (text: string) => void;
}

export interface RecordResult {
  cases: Case[];
  /** Cases per input source. */
  summary: Record<CaseSource, number>;
  /** Cases that cannot serve as evidence: `unsupported` or `nondeterministic` outcomes. */
  unsupported: number;
}

/**
 * Copies `.js/.cjs/.mjs` files and `package.json` files of `src` into `dest` (breadth-first, sorted, each
 * directory's package.json first), skipping `node_modules` and symlinks. Stops before the total would exceed
 * `limitBytes` and then reports `truncated`.
 */
export function snapshotOriginal(src: string, dest: string, limitBytes: number): { truncated: boolean } {
  let used = 0;
  const queue: string[][] = [[]];
  while (queue.length > 0) {
    const rel = queue.shift()!;
    const entries = readdirSync(join(src, ...rel), { withFileTypes: true }).sort((a, b) => {
      const rank = (name: string): number => (name === 'package.json' ? 0 : 1);
      return rank(a.name) - rank(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') queue.push([...rel, entry.name]);
        continue;
      }
      if (!entry.isFile() || !(entry.name === 'package.json' || SNAPSHOT_EXTENSIONS.has(extname(entry.name).toLowerCase()))) continue;
      const from = join(src, ...rel, entry.name);
      const size = statSync(from).size;
      if (used + size > limitBytes) return { truncated: true };
      used += size;
      mkdirSync(join(dest, ...rel), { recursive: true });
      copyFileSync(from, join(dest, ...rel, entry.name));
    }
  }
  return { truncated: false };
}

/** I6: keeps generated snapshots, build files and check diffs out of git when `.depkill/.gitignore` is missing. */
function ensureStateGitignore(root: string): void {
  const file = join(stateDir(root), '.gitignore');
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '*/original/\n*/runtime/\n.build/\n*/check.json\n');
}

/** On the first record in a project, keeps package.json and the lockfile as they were before any removal. */
function snapshotBaseline(project: ProjectInfo): void {
  const dir = join(stateDir(project.root), 'baseline');
  if (existsSync(join(dir, 'package.json'))) return;
  mkdirSync(dir, { recursive: true });
  if (project.lockfile !== null) copyFileSync(project.lockfile, join(dir, basename(project.lockfile)));
  copyFileSync(join(project.root, 'package.json'), join(dir, 'package.json'));
}

function assertDirectDependency(project: ProjectInfo, pkg: string): string {
  const { dependencies = {}, devDependencies = {}, optionalDependencies = {} } = project.pkg;
  if (![dependencies, devDependencies, optionalDependencies].some((deps) => Object.hasOwn(deps, pkg))) {
    throw new DepkillError(`"${pkg}" is not a direct dependency of this project (not in package.json dependencies or devDependencies).`);
  }
  const dir = findPackageDir(pkg, project.root);
  if (dir === null) throw new DepkillError(`"${pkg}" is not installed; run your package manager's install first.`);
  return dir;
}

function inputsPath(pkg: string): string {
  return `.depkill/${pkgSafe(pkg)}/inputs.mjs`;
}

function noInputsError(project: ProjectInfo, pkg: string, used: string[]): DepkillError {
  const why = used.length === 0 ? 'it is not imported by any project source file' : 'no call sites with literal arguments or typed parameters were found';
  const ts = project.ts === null ? ', or install typescript for call-site and generated inputs' : '';
  // Name the export ids the project actually uses, so the example is not misleading for named imports.
  const ids = used.filter((id) => exportName(id) !== '*');
  const example = (ids.length > 0 ? ids : ['#default']).map((id) => `"${id}": [["arg", 1]]`).join(', ');
  const forIds = ids.length > 0 ? ` for the used export ids (${ids.join(', ')})` : '';
  return new DepkillError(`Nothing to record for "${pkg}": ${why}. Add argument lists to ${inputsPath(pkg)}${forIds} `
    + `(export default { ${example} })${ts}.`);
}

function countBy<T>(items: T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

function report(pkg: string, version: string, result: RecordResult, missing: string[], project: ProjectInfo): string {
  const { cases, summary } = result;
  const lines = [`Recorded ${cases.length} cases for ${pkg}@${version}`];
  for (const source of ['callsite', 'agent', 'generated'] as const) lines.push(`  ${source.padEnd(17)}${summary[source]}`);
  const unsupported = cases.filter((c) => c.outcome.kind === 'unsupported');
  if (unsupported.length > 0) {
    lines.push(`  ${'unsupported'.padEnd(17)}${unsupported.length}`);
    const reasons = countBy(unsupported, (c) => (c.outcome.kind === 'unsupported' ? `${c.exportId}: ${c.outcome.reason}` : ''));
    for (const [reason, n] of reasons) lines.push(`    ${reason} (x${n})`);
  }
  const nondeterministic = cases.filter((c) => c.outcome.kind === 'nondeterministic');
  if (nondeterministic.length > 0) {
    const ids = [...new Set(nondeterministic.map((c) => c.exportId))].join(', ');
    lines.push(`  ${'nondeterministic'.padEnd(17)}${nondeterministic.length} (${ids})`);
  }
  for (const id of missing) lines.push(`  no inputs for ${id}: add argument lists to ${inputsPath(pkg)}`);
  // An export whose cases are mostly unsupported (e.g. a middleware factory returning a function) cannot be proven.
  for (const [id, total] of countBy(cases, (c) => c.exportId)) {
    const uncomparable = cases.filter((c) => c.exportId === id && c.outcome.kind !== 'return' && c.outcome.kind !== 'throw').length;
    if (uncomparable * 2 > total) {
      lines.push(`Warning: ${uncomparable} of ${total} ${id} cases cannot be compared, so a replacement for ${id} `
        + 'cannot be proven; prefer a package whose cases return comparable values.');
    }
  }
  if (project.ts === null) {
    lines.push('Note: typescript is not installed in this project, so only agent inputs were used; '
      + 'install it (e.g. npm i -D typescript) for call-site and type-generated inputs.');
  }
  lines.push(`Next: write your replacement, then depkill check ${pkg}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Records how `pkg` (a direct dependency) behaves: collects inputs (call sites, agent inputs, generated),
 * runs them against the installed package in a child process and writes `.depkill/<pkg-safe>/cases.jsonl`
 * and `meta.json`, the original package code under `original/`, and — on the first record in the project —
 * `.depkill/baseline/` (package.json + lockfile), plus `runtime/` (R43: the original and its dependency closure,
 * runnable after removal; meta.json `holdoutAvailable`/`holdoutReason` say whether it could be written).
 * DepkillError (exit 2) when `pkg` is not a direct dependency or there is nothing to record.
 */
export async function runRecord(project: ProjectInfo, pkg: string, opts: RecordOptions): Promise<RecordResult> {
  const log = opts.log ?? ((text: string): void => { process.stdout.write(text); });
  const dir = stateDir(project.root, pkg);
  const pkgDir = assertDirectDependency(project, pkg);
  let version = '0.0.0';
  try {
    version = readJson<PackageJson>(join(pkgDir, 'package.json')).version ?? '0.0.0';
  } catch (error) {
    throw new DepkillError(`Cannot read ${pkg} manifest: ${error instanceof Error ? error.message : String(error)}`);
  }

  const sites = scanUsage(project, new Set([pkg]));
  const used = [...new Set(sites.flatMap((s) => s.exportIds))].sort();
  const target: ChildTarget = { kind: 'package', name: pkg, resolveFrom: project.root };
  const runOptions = { caseTimeoutMs: opts.caseTimeoutMs, cwd: project.root };
  const exportKinds: Record<string, ExportKind> = await probeExports(target, used, runOptions);
  const inputs = collectInputs(project, pkg, sites, { maxGenerated: opts.maxGenerated, exportKinds });
  if (inputs.length === 0) throw noInputsError(project, pkg, used);

  const cases = await runCases(target, inputs, runOptions);
  const summary: Record<CaseSource, number> = { callsite: 0, agent: 0, generated: 0 };
  for (const c of cases) summary[c.source] += 1;
  const result: RecordResult = {
    cases, summary, unsupported: cases.filter((c) => c.outcome.kind === 'unsupported' || c.outcome.kind === 'nondeterministic').length,
  };

  mkdirSync(dir, { recursive: true });
  ensureStateGitignore(project.root);
  writeFileSync(join(dir, 'cases.jsonl'), cases.map((c) => `${JSON.stringify(c)}\n`).join(''));
  const original = join(dir, 'original');
  rmSync(original, { recursive: true, force: true });
  const { truncated } = snapshotOriginal(pkgDir, original, ORIGINAL_LIMIT_BYTES);
  snapshotBaseline(project);
  // R43: a runnable copy of the original and its closure, for the gate's holdout after the package is removed.
  const runtime = snapshotRuntime(project, pkg, join(dir, 'runtime'));
  writeJson(join(dir, 'meta.json'), {
    pkg, version, exportIds: [...new Set([...used, ...cases.map((c) => c.exportId)])].sort(),
    // C1: the gate accepts any compared case as evidence for a plain-value export, only real cases for functions.
    exportKinds,
    recordedAt: new Date().toISOString(), originalTruncated: truncated, sources: summary,
    holdoutAvailable: runtime.available, ...(runtime.available ? {} : { holdoutReason: runtime.reason }),
  });

  const missing = used.filter((id) => exportName(id) !== '*' && exportKinds[id] === 'function' && !cases.some((c) => c.exportId === id));
  log(report(pkg, version, result, missing, project));
  return result;
}
