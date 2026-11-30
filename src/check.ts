import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { loadableReplacement, resolveReplacementFiles, type ReplacementFiles } from './replacement.js';
import { exportSubpath } from './runtime/protocol.js';
import { replacementSandboxAvailable, runCases } from './runner.js';
import { outcomesEqual } from './serialize.js';
import { DepkillError, type Case, type CaseInput, type CheckFailure, type CheckResult, type Outcome, type ProjectInfo } from './types.js';
import { stateDir, writeJson } from './util/fs.js';
import { paint, truncate } from './util/term.js';

const SHOWN_FAILURES = 10;
const SHOWN_CHARS = 200;
/** R31: shown once per check when replacement replays cannot be confined to their own files. */
export const SANDBOX_UNAVAILABLE = 'runtime sandbox unavailable on this Node version';
const SOURCES = new Set(['callsite', 'agent', 'generated']);
const OUTCOME_KINDS = new Set(['return', 'throw', 'unsupported', 'nondeterministic']);

export interface CheckOptions {
  /** `--replacement`: root replacement file (relative paths resolve from the project root). */
  replacement?: string;
  /** Per-execution timeout passed to runCases (default: runCases' default, as for record). */
  caseTimeoutMs?: number;
  /** Human-readable output. Default: stdout. */
  log?: (text: string) => void;
  color?: boolean;
}

function isCase(value: unknown): value is Case {
  if (value === null || typeof value !== 'object') return false;
  const c = value as Partial<Case>;
  return typeof c.id === 'string' && typeof c.exportId === 'string' && typeof c.source === 'string' && SOURCES.has(c.source)
    && Array.isArray(c.args) && c.outcome !== null && typeof c.outcome === 'object' && OUTCOME_KINDS.has(c.outcome.kind);
}

/** Cases recorded by `depkill record`; DepkillError when there are none or the file is corrupt. */
export function readRecordedCases(project: ProjectInfo, pkg: string): Case[] {
  const file = join(stateDir(project.root, pkg), 'cases.jsonl');
  if (!existsSync(file)) throw new DepkillError(`No recorded cases for ${pkg}; run depkill record ${pkg} first.`);
  const cases: Case[] = [];
  const ids = new Set<string>();
  readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
    if (!isCase(parsed) || ids.has(parsed.id)) {
      throw new DepkillError(`${file}:${index + 1} is not a valid recorded case; run depkill record ${pkg} again.`);
    }
    ids.add(parsed.id);
    cases.push(parsed);
  });
  if (cases.length === 0) throw new DepkillError(`No recorded cases for ${pkg}; run depkill record ${pkg} first.`);
  return cases;
}

function toInput({ id, exportId, source, args }: CaseInput): CaseInput {
  return { id, exportId, source, args };
}

/** Replays `group` (all of one subpath) against its replacement file, or fails it when none is configured. */
async function replay(project: ProjectInfo, subpath: string, file: string | undefined, group: CaseInput[], opts: { caseTimeoutMs?: number }): Promise<Map<string, Outcome>> {
  if (file === undefined) {
    const missing: Outcome = { kind: 'unsupported', reason: `no replacement for ${subpath}` };
    return new Map(group.map((c) => [c.id, missing]));
  }
  const path = loadableReplacement(project, file);
  // Same runtime as record: same child, same double run, same async/unsupported rules, same cwd.
  const replayed = await runCases({ kind: 'file', path }, group.map(toInput), { caseTimeoutMs: opts.caseTimeoutMs, cwd: project.root });
  return new Map(replayed.map((c) => [c.id, c.outcome]));
}

/**
 * Runs `inputs` against the replacement files (root file for `#…` ids, configured subpath files for `/sub#…` ids),
 * sandboxed exactly as `check` replays recorded cases; a subpath without a replacement file is `unsupported`.
 * Used by check and by the gate's holdout (R43).
 */
export async function replayAgainstReplacement(project: ProjectInfo, files: ReplacementFiles, inputs: CaseInput[], opts: { caseTimeoutMs?: number } = {}): Promise<Map<string, Outcome>> {
  const groups = new Map<string, CaseInput[]>();
  for (const c of inputs) {
    const subpath = exportSubpath(c.exportId);
    groups.set(subpath, [...(groups.get(subpath) ?? []), c]);
  }
  const actual = new Map<string, Outcome>();
  for (const [subpath, group] of groups) {
    const file = subpath === '' ? files.root : Object.hasOwn(files.subpaths, subpath) ? files.subpaths[subpath] : undefined;
    for (const [id, outcome] of await replay(project, subpath, file, group, opts)) actual.set(id, outcome);
  }
  return actual;
}

/**
 * Replays every recorded case of `pkg` whose original outcome is `return` or `throw` against the replacement
 * (root file for `#…` ids, configured subpath files for `/sub#…` ids) and compares outcomes with outcomesEqual.
 * Cases recorded as unsupported/nondeterministic are `skipped`; any other replacement outcome that differs —
 * including unsupported ones such as 'export not found' or nondeterminism — is a failure. Writes
 * `.depkill/<pkg-safe>/check.json` and prints a summary.
 */
export async function runCheck(project: ProjectInfo, pkg: string, opts: CheckOptions = {}): Promise<CheckResult> {
  const log = opts.log ?? ((text: string): void => { process.stdout.write(text); });
  const cases = readRecordedCases(project, pkg);
  const files = resolveReplacementFiles(project, pkg, opts.replacement);
  const replayable = cases.filter((c) => c.outcome.kind === 'return' || c.outcome.kind === 'throw');

  const actual = await replayAgainstReplacement(project, files, replayable, opts);

  const failures: CheckFailure[] = replayable
    .filter((c) => !outcomesEqual(c.outcome, actual.get(c.id)!))
    .map((c) => ({ caseId: c.id, exportId: c.exportId, source: c.source, expected: c.outcome, actual: actual.get(c.id)! }));
  const result: CheckResult = {
    pkg, total: replayable.length, passed: replayable.length - failures.length, skipped: cases.length - replayable.length, failures,
  };
  writeJson(join(stateDir(project.root, pkg), 'check.json'), result);
  log(renderCheck(result, { color: opts.color ?? false, cases, checkJson: relative(project.root, join(stateDir(project.root, pkg), 'check.json')) }));
  if (!replacementSandboxAvailable()) log(`Note: ${SANDBOX_UNAVAILABLE}
`);
  return result;
}

/** A check passes only when at least one case was compared and none failed: 0/0 proves nothing (R30). */
export function checkPassed(result: CheckResult): boolean {
  return result.total > 0 && result.failures.length === 0;
}

function shown(value: unknown): string {
  return truncate(JSON.stringify(value), SHOWN_CHARS);
}

/**
 * `✓ 212/214 cases match` (✗ when any case fails), the skipped count, then up to 10 failures with export id,
 * source, args, expected and actual outcome (encoded JSON, each truncated to 200 characters). With no comparable
 * case (R30) the first line is `✗ No comparable cases — nothing was proven`.
 */
export function renderCheck(result: CheckResult, opts: { color: boolean; cases?: Case[]; checkJson?: string }): string {
  const { color } = opts;
  const lines = result.total === 0
    ? [`${paint('red', '✗', color)} No comparable cases — nothing was proven`]
    : [`${checkPassed(result) ? paint('green', '✓', color) : paint('red', '✗', color)} ${result.passed}/${result.total} cases match`];
  if (result.skipped > 0) lines.push(`  ${result.skipped} skipped (unsupported or nondeterministic when recorded)`);
  const args = new Map((opts.cases ?? []).map((c) => [c.id, c.args]));
  for (const failure of result.failures.slice(0, SHOWN_FAILURES)) {
    lines.push('', `  ${paint('bold', `${failure.exportId} (${failure.source})`, color)} case ${failure.caseId}`);
    if (args.has(failure.caseId)) lines.push(`    args:     ${shown(args.get(failure.caseId))}`);
    lines.push(`    expected: ${shown(failure.expected)}`, `    actual:   ${paint('red', shown(failure.actual), color)}`);
  }
  const more = result.failures.length - SHOWN_FAILURES;
  if (more > 0) lines.push('', `  … and ${more} more failures${opts.checkJson === undefined ? '' : ` (see ${opts.checkJson})`}`);
  return `${lines.join('\n')}\n`;
}
