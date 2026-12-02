// `gate <pkg>`: the done rule. Replays the recorded cases and fresh holdout inputs near real usage (R43), runs the
// anti-cheat checks on every replacement file, checks package.json against the baseline and runs the project's own
// typecheck and tests. Every check runs (so the agent sees every problem at once) except the slow typecheck/tests,
// which are skipped once anything failed.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { checkNoEmbeddedOutputs, checkNotCopied, checkSelfContained } from './anticheat.js';
import { readRecordedCases, runCheck, SANDBOX_UNAVAILABLE } from './check.js';
import { holdoutCheck } from './gate/holdout.js';
import { runProcess, type ProcessResult } from './gate/process.js';
import { resolveReplacementFiles, type ReplacementFiles } from './replacement.js';
import { replacementSandboxAvailable } from './runner.js';
import { exportName } from './runtime/protocol.js';
import { DepkillError, type Case, type CheckResult, type GateCheck, type GateResult, type PackageJson, type ProjectInfo } from './types.js';
import { pkgSafe, readJson, stateDir, writeJson } from './util/fs.js';
import { paint } from './util/term.js';
import { collectRelativeImports, listSourceFiles, scanUsage } from './usage.js';

export { runShell } from './gate/process.js';

export interface GateOptions {
  /** `--test-cmd`: shell command used instead of `<pm> test`. */
  testCmd?: string;
  /** `--skip-tests`. */
  skipTests: boolean;
  /** Progress lines while slow steps run. Default: none. */
  progress?: (text: string) => void;
  /** R43: seed for the holdout inputs (tests only). Default (R46): holdoutSeedFor(fingerprint). */
  holdoutSeed?: number;
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const SLOW_TIMEOUT_MS = 10 * 60 * 1000;
const SHOWN_IDS = 5;
/** R42: accepted generated mismatches may not exceed this share of the compared generated cases. */
const MAX_ACCEPTED_RATIO = 0.1;
const NAME_WIDTH = 19;
const RERECORD = 're-run depkill record';
const NPM_DEFAULT_TEST = 'Error: no test specified';

const pass = (name: string, detail: string): GateCheck => ({ name, status: 'pass', detail });
const fail = (name: string, detail: string): GateCheck => ({ name, status: 'fail', detail });
const skipped = (name: string, detail: string): GateCheck => ({ name, status: 'skipped', detail });

function listIds(ids: string[]): string {
  const more = ids.length - SHOWN_IDS;
  return `${ids.slice(0, SHOWN_IDS).join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
}

const compared = (c: Case): boolean => c.outcome.kind === 'return' || c.outcome.kind === 'throw';
const isReal = (c: Case): boolean => c.source !== 'generated';

const uncomparable = (c: Case): boolean => !compared(c);

/**
 * C1: why each judged export (meta.json `exportIds` except `#*`; the case export ids when there is no list) lacks
 * evidence. A function export needs at least one compared real (callsite/agent) case, and no more uncomparable real
 * cases than compared ones; a plain-value export (`exportKinds`) needs one compared case from any source.
 */
function unprovenExports(pkg: string, cases: Case[], evidence: RecordedExports): string[] {
  const ids = (evidence.exportIds ?? [...new Set(cases.map((c) => c.exportId))]).filter((id) => exportName(id) !== '*');
  return [...new Set(ids)].sort().flatMap((id) => {
    const own = cases.filter((c) => c.exportId === id);
    const real = own.filter(isReal);
    const comparedReal = real.filter(compared).length;
    const isValue = evidence.exportKinds?.[id] === 'value';
    const comparedAny = isValue ? own.filter(compared).length : comparedReal;
    const missing = real.filter(uncomparable).length;
    if (comparedAny >= 1 && missing <= comparedAny) return [];
    return [`\`${id}\` cannot be proven (${comparedReal} of ${real.length} real cases comparable; `
      + `add inputs to .depkill/${pkgSafe(pkg)}/inputs.mjs or pick another package)`];
  });
}

/**
 * `cases-real`: every compared callsite/agent case matches, and every used export has usable evidence (C1,
 * unprovenExports). No compared real case at all is a failure (R27) unless every used export is a plain value
 * proven by a compared case: generated inputs alone are no evidence of how the project calls the package.
 */
export function casesRealCheck(pkg: string, cases: Case[], result: CheckResult, evidence: RecordedExports = {}): { check: GateCheck; compared: number } {
  const real = cases.filter((c) => isReal(c) && compared(c));
  const unproven = unprovenExports(pkg, cases, evidence);
  const judged = (evidence.exportIds ?? cases.map((c) => c.exportId)).filter((id) => exportName(id) !== '*');
  if (real.length === 0 && (unproven.length > 0 || judged.length === 0)) {
    const lines = [`no real-usage evidence: add inputs to .depkill/${pkgSafe(pkg)}/inputs.mjs and re-record`, ...unproven];
    return { check: fail('cases-real', lines.join('\n')), compared: 0 };
  }
  const failed = result.failures.filter((f) => f.source !== 'generated').map((f) => f.caseId);
  const summary = `${real.length - failed.length}/${real.length} real-usage cases match`;
  const problems = [
    ...(failed.length === 0 ? [] : [`${summary}; failing: ${listIds(failed)} (run depkill check ${pkg} for details)`]),
    ...unproven,
  ];
  const check = problems.length === 0 ? pass('cases-real', summary) : fail('cases-real', problems.join('\n'));
  return { check, compared: real.length };
}

/** What record saw: meta.json `exportIds` and `exportKinds`. */
export interface RecordedExports {
  exportIds?: string[];
  exportKinds?: Record<string, string>;
}

interface AcceptedEntry {
  caseId: string;
  reason: string;
}

function isEntry(value: unknown): value is AcceptedEntry {
  if (value === null || typeof value !== 'object') return false;
  const entry = value as Partial<AcceptedEntry>;
  return typeof entry.caseId === 'string' && typeof entry.reason === 'string';
}

/**
 * `cases-generated`: every failing generated case is listed in `accepted.json` (`accepted`: its parsed content, or
 * undefined when there is none) with a non-empty reason. A malformed file, an empty reason, an unknown case id
 * (stale) or a non-generated case id is itself a failure.
 */
export function casesGeneratedCheck(pkg: string, cases: Case[], result: CheckResult, accepted: unknown): { check: GateCheck; compared: number; accepted: number } {
  const name = 'cases-generated';
  const file = `.depkill/${pkgSafe(pkg)}/accepted.json`;
  const generated = cases.filter((c) => !isReal(c) && compared(c));
  const failed = result.failures.filter((f) => f.source === 'generated').map((f) => f.caseId);
  if (accepted !== undefined && (!Array.isArray(accepted) || !accepted.every(isEntry))) {
    return { check: fail(name, `${file} must be a JSON array of { "caseId": "<id>", "reason": "<why the difference is acceptable>" }`), compared: generated.length, accepted: 0 };
  }
  const entries = (accepted ?? []) as AcceptedEntry[];
  const byId = new Map(cases.map((c) => [c.id, c]));
  const problems: string[] = [];
  const valid = new Set<string>();
  for (const { caseId, reason } of entries) {
    const recordedCase = byId.get(caseId);
    if (recordedCase === undefined) problems.push(`${file} lists "${caseId}", which is not a recorded case (stale entry: remove it)`);
    else if (recordedCase.source !== 'generated') problems.push(`${file} lists "${caseId}", a ${recordedCase.source} case: only generated cases can be accepted`);
    else if (reason.trim() === '') problems.push(`${file} entry "${caseId}" has no reason: say why the difference is acceptable`);
    else valid.add(caseId);
  }
  const unaccepted = failed.filter((id) => !valid.has(id));
  const acceptedCount = failed.length - unaccepted.length;
  if (acceptedCount > MAX_ACCEPTED_RATIO * generated.length) {
    problems.push(`too many accepted mismatches (${acceptedCount} of ${generated.length}); fix the replacement instead of accepting`);
  }
  if (unaccepted.length > 0) {
    problems.unshift(`${unaccepted.length} generated case${unaccepted.length === 1 ? '' : 's'} differ from the original: ${listIds(unaccepted)}. `
      + `Fix the replacement, or add { "caseId": "<id>", "reason": "<why the difference is acceptable>" } to ${file} (run depkill check ${pkg} to see them)`);
  }
  if (problems.length > 0) return { check: fail(name, problems.join('\n')), compared: generated.length, accepted: acceptedCount };
  if (generated.length === 0) return { check: pass(name, 'no generated cases'), compared: 0, accepted: 0 };
  const summary = `${generated.length - failed.length}/${generated.length} generated cases match`;
  return {
    check: pass(name, acceptedCount === 0 ? summary : `${summary}; ${acceptedCount} accepted in ${file}`),
    compared: generated.length, accepted: acceptedCount,
  };
}

function depNames(pkg: PackageJson): Set<string> {
  return new Set(DEP_FIELDS.flatMap((field) => Object.keys(pkg[field] ?? {})));
}

/** `removed` and `no-new-deps`, against `.depkill/baseline/package.json` (`baseline`: null when missing). */
export function dependencyChecks(pkg: string, current: PackageJson, baseline: PackageJson | null): [GateCheck, GateCheck] {
  if (baseline === null) {
    const detail = `no baseline (.depkill/baseline/package.json): ${RERECORD}`;
    return [fail('removed', detail), fail('no-new-deps', detail)];
  }
  const fields = DEP_FIELDS.filter((field) => Object.hasOwn(current[field] ?? {}, pkg));
  const removed = fields.length === 0 ? pass('removed', `${pkg} is not in package.json`)
    : fail('removed', `${pkg} is still in ${fields.join(', ')} of package.json: remove it and reinstall`);
  const before = depNames(baseline);
  const added = [...depNames(current)].filter((name) => name !== 'depkill' && !before.has(name)).sort();
  const noNew = added.length === 0 ? pass('no-new-deps', 'no dependencies added')
    : fail('no-new-deps', `added since the baseline (.depkill/baseline/package.json): ${added.join(', ')}; a replacement must not add dependencies`);
  return [removed, noNew];
}

function readBaseline(project: ProjectInfo): PackageJson | null {
  const file = join(stateDir(project.root), 'baseline', 'package.json');
  if (!existsSync(file)) return null;
  try {
    return readJson<PackageJson>(file);
  } catch (error) {
    throw new DepkillError(`${error instanceof Error ? error.message : String(error)} (the baseline is written by the first depkill record)`);
  }
}

export function noImportsLeft(project: ProjectInfo, pkg: string): GateCheck {
  const sites = scanUsage(project, new Set([pkg]));
  if (sites.length === 0) return pass('no-imports-left', `no imports of ${pkg} left`);
  const where = sites.map((s) => `${s.file}:${s.line}`).join(', ');
  return fail('no-imports-left', `${pkg} is still imported at ${where}: import your replacement instead`);
}

const relPath = (root: string, file: string): string => relative(root, file).split(sep).join('/');
const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';
const foldCase = (value: string): string => (FOLD_CASE ? value.toLowerCase() : value);
const RESOLVE_EXTS = ['.js', '.cjs', '.mjs', '.jsx', '.ts', '.cts', '.mts', '.tsx'];

function realpathSafe(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    return file;
  }
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveRelativeTarget(fromFile: string, specifier: string, targetByReal: Map<string, string>): string | null {
  const clean = specifier.split(/[?#]/)[0]!;
  const base = resolve(dirname(fromFile), clean);
  const candidates = [base];
  if (base.endsWith('.js')) candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
  else if (base.endsWith('.mjs')) candidates.push(`${base.slice(0, -4)}.mts`);
  else if (base.endsWith('.cjs')) candidates.push(`${base.slice(0, -4)}.cts`);
  for (const ext of RESOLVE_EXTS) candidates.push(`${base}${ext}`);
  for (const ext of RESOLVE_EXTS) candidates.push(join(base, `index${ext}`));
  for (const candidate of candidates) {
    if (!isRegularFile(candidate)) continue;
    const hit = targetByReal.get(foldCase(realpathSafe(candidate)));
    if (hit !== undefined) return hit;
  }
  return null;
}

/** Root-relative `/` importers per replacement file (`files.root` and `files.subpaths`). */
export function findImporters(project: ProjectInfo, files: ReplacementFiles): Map<string, string[]> {
  const targets = [...new Set([files.root, ...Object.values(files.subpaths)])];
  const targetByReal = new Map<string, string>();
  const importers = new Map<string, Set<string>>();
  for (const file of targets) {
    const rel = relPath(project.root, file);
    targetByReal.set(foldCase(realpathSafe(file)), rel);
    importers.set(rel, new Set());
  }
  for (const file of listSourceFiles(project.root)) {
    if (targetByReal.has(foldCase(realpathSafe(file)))) continue;
    const text = readFileSync(file, 'utf8');
    if (!text.includes('./') && !text.includes('../')) continue;
    const fromRel = relPath(project.root, file);
    for (const spec of collectRelativeImports(project, file, text)) {
      const targetRel = resolveRelativeTarget(file, spec, targetByReal);
      if (targetRel !== null) importers.get(targetRel)!.add(fromRel);
    }
  }
  return new Map([...importers].map(([target, set]) => [target, [...set].sort()]));
}

/** `wired`: every configured replacement file is actually imported/required by at least one project source file. */
export function wiredCheck(project: ProjectInfo, files: ReplacementFiles, importers: Map<string, string[]>): GateCheck {
  const targets = [...new Set([files.root, ...Object.values(files.subpaths)])].map((f) => relPath(project.root, f));
  const missing = targets.filter((rel) => (importers.get(rel) ?? []).length === 0);
  if (missing.length > 0) {
    return fail('wired', missing.map((rel) => `replacement ${rel} is not imported anywhere`).join('\n'));
  }
  return pass('wired', 'replacement is imported by project code');
}

function globToRegExp(pattern: string): RegExp {
  let re = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { re += '(?:.+/)?'; i += 2; }
        else { re += '.*'; i += 1; }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (/[.*+?^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`${re}$`);
}

/** Whether `rel` (root-relative `/`) is included by an npm `package.json` `files` array. */
export function isCoveredByFiles(rel: string, files: unknown[]): boolean {
  const norm = rel.replace(/^\.?\//, '');
  const parts = norm.split('/');
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  let included = false;
  for (const entry of files) {
    if (typeof entry !== 'string') continue;
    let pat = entry.trim();
    if (pat === '') continue;
    const negate = pat.startsWith('!');
    if (negate) pat = pat.slice(1);
    pat = pat.replace(/^\.?\//, '').replace(/\/+$/, '');
    if (pat === '') continue;
    let matched: boolean;
    if (pat.includes('*') || pat.includes('?')) {
      const re = globToRegExp(pat);
      matched = prefixes.some((p) => re.test(p));
    } else {
      matched = norm === pat || norm.startsWith(`${pat}/`);
    }
    if (matched) included = !negate;
  }
  return included;
}

function alwaysShippedFiles(pkg: PackageJson): Set<string> {
  const out = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const norm = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (norm !== '') out.add(norm);
  };
  add(pkg.main);
  if (typeof pkg.bin === 'string') add(pkg.bin);
  else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const v of Object.values(pkg.bin)) add(v);
  }
  return out;
}

/** `ships`: when `package.json` declares `files`, a replacement imported by a shipped file must also ship. */
export function shipsCheck(project: ProjectInfo, files: ReplacementFiles, importers: Map<string, string[]>): GateCheck {
  if (!Array.isArray(project.pkg.files)) return skipped('ships', 'no files field in package.json');
  const entries = project.pkg.files;
  const always = alwaysShippedFiles(project.pkg);
  const isShipped = (rel: string): boolean => always.has(rel) || isCoveredByFiles(rel, entries);
  const targets = [...new Set([files.root, ...Object.values(files.subpaths)])].map((f) => relPath(project.root, f));
  const unshipped = targets.filter((rel) => !isShipped(rel)
    && (importers.get(rel) ?? []).some((imp) => isShipped(imp)));
  if (unshipped.length > 0) {
    return fail('ships', unshipped.map((rel) => `replacement ${rel} is not included in package.json files; it won't be published`).join('\n'));
  }
  return pass('ships', 'replacement files are covered by package.json files');
}

/** `self-contained`, `not-copied`, `no-embedded-outputs` over every replacement file (R4), one check per name. */
function antiCheatChecks(project: ProjectInfo, pkg: string, files: ReplacementFiles, cases: Case[]): GateCheck[] {
  const originalDir = join(stateDir(project.root, pkg), 'original');
  const perFile = [...new Set([files.root, ...Object.values(files.subpaths)])].map((file) => {
    const src = readFileSync(file, 'utf8');
    const opts = { ts: project.ts, fileName: file };
    return { rel: relPath(project.root, file), checks: [checkSelfContained(src, pkg, opts), checkNotCopied(src, originalDir, opts), checkNoEmbeddedOutputs(src, cases, opts)] };
  });
  return perFile[0]!.checks.map(({ name }, i) => {
    const results = perFile.map((f) => ({ rel: f.rel, check: f.checks[i]! }));
    const failing = results.filter((r) => r.check.status === 'fail');
    const shown = failing.length > 0 ? failing : results;
    const detail = shown.flatMap((r) => r.check.detail.split('\n').map((line) => `${r.rel}: ${line}`)).join('\n');
    return failing.length > 0 ? fail(name, detail) : pass(name, detail);
  });
}

function tail(result: ProcessResult): string {
  return result.output.trim() === '' ? '' : `\n${result.output.trimEnd()}`;
}

/** `typecheck`: the project's own `tsc --noEmit -p <root>` when it has a tsconfig.json and TypeScript. */
export async function typecheckCheck(project: ProjectInfo): Promise<GateCheck> {
  const name = 'typecheck';
  if (!project.hasTsconfig) return skipped(name, 'no tsconfig.json');
  if (project.ts === null) return skipped(name, 'typescript is not installed');
  let tsc: string;
  try {
    tsc = join(dirname(createRequire(join(project.root, 'package.json')).resolve('typescript/package.json')), 'bin', 'tsc');
  } catch {
    return skipped(name, 'typescript is not resolvable from the project root');
  }
  const result = await runProcess(process.execPath, [tsc, '--noEmit', '-p', project.root], { cwd: project.root, timeoutMs: SLOW_TIMEOUT_MS });
  if (result.timedOut) return fail(name, `tsc --noEmit timed out after 10 minutes${tail(result)}`);
  return result.code === 0 ? pass(name, 'tsc --noEmit passed') : fail(name, `tsc --noEmit failed (exit code ${result.code ?? 'none'}):${tail(result)}`);
}

function defaultTestCommand(project: ProjectInfo): string | null {
  const script = project.pkg.scripts?.test;
  if (script === undefined || script.trim() === '' || script.includes(NPM_DEFAULT_TEST)) return null;
  return project.pm === 'npm' ? 'npm test' : project.pm === 'pnpm' ? 'pnpm test' : 'yarn test';
}

async function testsCheck(project: ProjectInfo, opts: GateOptions): Promise<GateCheck> {
  const name = 'tests';
  if (opts.skipTests) return skipped(name, '--skip-tests');
  const cmd = opts.testCmd ?? defaultTestCommand(project);
  if (cmd === null) return skipped(name, 'no test script in package.json (pass --test-cmd "<command>" to run your tests)');
  opts.progress?.(`Running ${cmd} …\n`);
  const result = await runProcess(cmd, [], { cwd: project.root, timeoutMs: SLOW_TIMEOUT_MS, shell: true });
  if (result.timedOut) return fail(name, `${cmd} timed out after 10 minutes${tail(result)}`);
  return result.code === 0 ? pass(name, `${cmd} passed`) : fail(name, `${cmd} failed (exit code ${result.code ?? 'none'}):${tail(result)}`);
}

function readAccepted(project: ProjectInfo, pkg: string): { value: unknown } | { error: string } {
  const file = join(stateDir(project.root, pkg), 'accepted.json');
  if (!existsSync(file)) return { value: undefined };
  try {
    return { value: readJson<unknown>(file) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * R37: sha256 of every file the gate verdict depends on — each replacement file, `.depkill/<pkg-safe>/cases.jsonl`
 * and the root `package.json` — keyed by root-relative path with `/`. The card recomputes it to refuse a stale or
 * hand-edited gate.json. DepkillError when no replacement is configured.
 */
export function computeGateFingerprint(project: ProjectInfo, pkg: string): Record<string, string> {
  return fingerprintOf(project, pkg, false);
}

/**
 * C3: the fingerprint the holdout seed is drawn from — computeGateFingerprint, except that replacement files are
 * hashed with CRLF normalized to LF, so the same code checked out on Windows or Unix gets the same holdout inputs.
 */
export function holdoutFingerprint(project: ProjectInfo, pkg: string): Record<string, string> {
  return fingerprintOf(project, pkg, true);
}

/** Bytes with every CRLF pair turned into LF (latin1 round trip: byte-exact for any encoding). */
function lfBytes(bytes: Buffer): Buffer {
  return Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
}

function fingerprintOf(project: ProjectInfo, pkg: string, normalizeReplacements: boolean): Record<string, string> {
  const files = resolveReplacementFiles(project, pkg);
  const replacements = new Set([files.root, ...Object.values(files.subpaths)]);
  const paths = [...replacements, join(stateDir(project.root, pkg), 'cases.jsonl'), join(project.root, 'package.json')];
  const entries = [...new Set(paths)].map((file): [string, string] => {
    let digest = 'missing';
    try {
      const bytes = readFileSync(file);
      digest = createHash('sha256').update(normalizeReplacements && replacements.has(file) ? lfBytes(bytes) : bytes).digest('hex');
    } catch {
      // recorded as missing: the card cannot match it
    }
    return [relPath(project.root, file), digest];
  });
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * R46: the holdout seed, derived from the code under test so the same files always get the same verdict: the first
 * 31 bits of sha256 over the fingerprint entries of the replacement files and cases.jsonl (sorted by path; the root
 * package.json is left out). Any change to the replacement or the cases draws a new holdout set. runGate passes
 * holdoutFingerprint (C3: line endings do not pick the holdout).
 */
export function holdoutSeedFor(fingerprint: Record<string, string>): number {
  const entries = Object.entries(fingerprint).filter(([path]) => path !== 'package.json')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const digest = createHash('sha256').update(entries.map(([path, hash]) => `${path}\0${hash}\n`).join('')).digest();
  return digest.readUInt32BE(0) >>> 1;
}

/** meta.json `exportIds` / `exportKinds` as written by record; empty when there is no meta.json (C1 then judges case ids). */
function readRecordedExports(project: ProjectInfo, pkg: string): RecordedExports {
  const file = join(stateDir(project.root, pkg), 'meta.json');
  if (!existsSync(file)) return {};
  let meta: unknown;
  try {
    meta = readJson<unknown>(file);
  } catch (error) {
    throw new DepkillError(`${error instanceof Error ? error.message : String(error)} (${RERECORD})`);
  }
  const { exportIds, exportKinds } = (meta !== null && typeof meta === 'object' ? meta : {}) as { exportIds?: unknown; exportKinds?: unknown };
  const ids = Array.isArray(exportIds) && exportIds.every((id) => typeof id === 'string') ? exportIds as string[] : undefined;
  const kinds = exportKinds !== null && typeof exportKinds === 'object' && !Array.isArray(exportKinds)
    ? Object.fromEntries(Object.entries(exportKinds).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : undefined;
  return { ...(ids === undefined ? {} : { exportIds: ids }), ...(kinds === undefined ? {} : { exportKinds: kinds }) };
}

/** Checks 1–2: replays the cases (runCheck, quietly) and judges real and generated cases separately. */
export async function caseChecks(project: ProjectInfo, pkg: string, cases: Case[]): Promise<{ checks: GateCheck[]; real: number; generated: number; accepted: number; sandboxed: boolean }> {
  let result: CheckResult;
  try {
    result = await runCheck(project, pkg, { log: () => {} });
  } catch (error) {
    if (!(error instanceof DepkillError)) throw error;
    return {
      checks: [fail('cases-real', `could not replay the recorded cases: ${error.message}`), fail('cases-generated', 'not compared (see cases-real)')],
      real: 0, generated: 0, accepted: 0, sandboxed: false,
    };
  }
  const judged = casesRealCheck(pkg, cases, result, readRecordedExports(project, pkg));
  const real = replacementSandboxAvailable() ? judged
    : { ...judged, check: { ...judged.check, detail: `${judged.check.detail} (${SANDBOX_UNAVAILABLE})` } };
  const acceptedFile = readAccepted(project, pkg);
  const generated = 'error' in acceptedFile
    ? { check: fail('cases-generated', acceptedFile.error), compared: cases.filter((c) => !isReal(c) && compared(c)).length, accepted: 0 }
    : casesGeneratedCheck(pkg, cases, result, acceptedFile.value);
  return {
    checks: [real.check, generated.check], real: real.compared, generated: generated.compared, accepted: generated.accepted,
    sandboxed: replacementSandboxAvailable(),
  };
}

/**
 * Runs the gate for `pkg` and writes `.depkill/<pkg-safe>/gate.json`. `pass` = no check failed. DepkillError
 * (exit 2) when nothing was recorded or no replacement is configured.
 */
export async function runGate(project: ProjectInfo, pkg: string, opts: GateOptions): Promise<GateResult> {
  const cases = readRecordedCases(project, pkg);
  const files = resolveReplacementFiles(project, pkg);
  // Taken before anything runs: the verdict is about exactly these bytes.
  const fingerprint = computeGateFingerprint(project, pkg);
  const holdoutSeed = opts.holdoutSeed ?? holdoutSeedFor(holdoutFingerprint(project, pkg));
  const replayed = await caseChecks(project, pkg, cases);
  opts.progress?.('Running holdout cases …\n');
  const holdout = await holdoutCheck(project, pkg, cases, files, holdoutSeed);
  const importers = findImporters(project, files);
  const checks: GateCheck[] = [
    ...replayed.checks,
    holdout.check,
    ...dependencyChecks(pkg, project.pkg, readBaseline(project)),
    noImportsLeft(project, pkg),
    wiredCheck(project, files, importers),
    shipsCheck(project, files, importers),
    ...antiCheatChecks(project, pkg, files, cases),
  ];
  const blocked = (): boolean => checks.some((c) => c.status === 'fail');
  const slowSkipped = (name: string): GateCheck => skipped(name, 'fix the failing checks above first');
  if (blocked()) checks.push(slowSkipped('typecheck'));
  else {
    if (project.hasTsconfig && project.ts !== null) opts.progress?.('Running tsc --noEmit …\n');
    checks.push(await typecheckCheck(project));
  }
  checks.push(blocked() ? slowSkipped('tests') : await testsCheck(project, opts));

  const result: GateResult = {
    pkg, pass: !blocked(), realCases: replayed.real, generatedCases: replayed.generated, acceptedMismatches: replayed.accepted,
    checks, at: new Date().toISOString(), sandboxed: replayed.sandboxed, fingerprint, holdoutCases: holdout.compared, holdoutSeed,
  };
  writeJson(join(stateDir(project.root, pkg), 'gate.json'), result);
  return result;
}

/** One line per check (✓ pass, ✗ fail, – skipped; further detail lines indented), then the verdict. */
export function renderGate(result: GateResult, opts: { color: boolean }): string {
  const { color } = opts;
  const mark = (status: GateCheck['status']): string => (status === 'pass' ? paint('green', '✓', color)
    : status === 'fail' ? paint('red', '✗', color) : paint('dim', '–', color));
  const lines = result.checks.flatMap((c) => {
    const [first = '', ...rest] = c.detail.split('\n');
    return [`${mark(c.status)} ${c.name.padEnd(NAME_WIDTH)}  ${first}`.trimEnd(), ...rest.map((line) => `${' '.repeat(NAME_WIDTH + 4)}${line}`.trimEnd())];
  });
  lines.push('', `holdout: ${result.holdoutCases} fresh cases`);
  lines.push(result.sandboxed ? 'runtime sandbox: on' : 'runtime sandbox: off (needs Node 22.13+ or 23.5+ for stable --permission)');
  if (result.acceptedMismatches > 0) {
    lines.push('', `Accepted generated mismatches: ${result.acceptedMismatches} (see .depkill/${pkgSafe(result.pkg)}/accepted.json)`);
  }
  lines.push('', result.pass ? paint('green', 'Gate passed. Run depkill card.', color)
    : `Gate failed: fix the ✗ checks above, then run depkill gate ${result.pkg} again.`);
  return `${lines.join('\n')}\n`;
}
