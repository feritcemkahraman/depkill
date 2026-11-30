// R43: the gate's `holdout` check. Static detection of embedded outputs is whack-a-mole (a lookup table can be built
// from char codes or joined pieces); fresh inputs near the project's real usage, answered by the ORIGINAL package
// (from record's runtime snapshot) and by the replacement, catch any table of recorded answers.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { replayAgainstReplacement } from '../check.js';
import { generateHoldoutInputs, perturbable } from '../holdout/perturb.js';
import type { ReplacementFiles } from '../replacement.js';
import { runCases } from '../runner.js';
import { outcomesEqual } from '../serialize.js';
import { type Case, type GateCheck, type Outcome, type ProjectInfo } from '../types.js';
import { pkgSafe, readJson, stateDir } from '../util/fs.js';
import { truncate } from '../util/term.js';

const NAME = 'holdout';
const SHOWN_MISMATCHES = 5;
const SHOWN_CHARS = 120;
const RERECORD = 're-run depkill record';

interface HoldoutMeta {
  holdoutAvailable?: unknown;
  holdoutReason?: unknown;
}

const compared = (outcome: Outcome): boolean => outcome.kind === 'return' || outcome.kind === 'throw';
const shown = (value: unknown): string => truncate(JSON.stringify(value), SHOWN_CHARS);

function readMeta(project: ProjectInfo, pkg: string): HoldoutMeta | null {
  const file = join(stateDir(project.root, pkg), 'meta.json');
  if (!existsSync(file)) return null;
  try {
    const meta = readJson<unknown>(file);
    return meta !== null && typeof meta === 'object' ? meta as HoldoutMeta : null;
  } catch {
    return null;
  }
}

/**
 * Runs min(60, 6 × real cases) perturbed real-usage inputs (seeded by `seed`) against the original package's runtime
 * snapshot and against the replacement (sandboxed like check), and compares every pair whose original outcome is a
 * return or throw. `skipped` when record could not snapshot the original (meta.json says why), no real case has a
 * perturbable argument (R48) or every perturbation drawn is already recorded (C1); a failure on any mismatch, on a
 * missing snapshot, or when the original gave no comparable outcome on any holdout input.
 */
export async function holdoutCheck(project: ProjectInfo, pkg: string, cases: Case[], files: ReplacementFiles, seed: number,
  opts: { caseTimeoutMs?: number } = {}): Promise<{ check: GateCheck; compared: number }> {
  const done = (status: GateCheck['status'], detail: string, count = 0): { check: GateCheck; compared: number } => ({ check: { name: NAME, status, detail }, compared: count });
  const meta = readMeta(project, pkg);
  if (meta?.holdoutAvailable === false) {
    return done('skipped', `original not runnable after removal: ${typeof meta.holdoutReason === 'string' ? meta.holdoutReason : 'unknown reason'}`);
  }
  const runtime = join(stateDir(project.root, pkg), 'runtime');
  if (meta?.holdoutAvailable !== true || !existsSync(join(runtime, 'package.json'))) {
    return done('fail', `no runtime snapshot of the original in .depkill/${pkgSafe(pkg)}/runtime: ${RERECORD}`);
  }
  const real = cases.filter((c) => c.source !== 'generated' && compared(c.outcome));
  // R48: nothing to vary is not evidence of cheating (e.g. only zero-argument calls): shown, not failed.
  if (!real.some((c) => c.args.some(perturbable))) return done('skipped', 'no perturbable arguments in real usage');
  const inputs = generateHoldoutInputs(real, cases, seed);
  // C1: real usage (plus generated cases) already covers every nearby input: nothing fresh to ask, not a cheat.
  if (inputs.length === 0) return done('skipped', 'all nearby inputs already recorded');

  let original: Case[];
  let actual: Map<string, Outcome>;
  try {
    original = await runCases({ kind: 'package', name: pkg, resolveFrom: runtime }, inputs, { caseTimeoutMs: opts.caseTimeoutMs, cwd: project.root });
    actual = await replayAgainstReplacement(project, files, inputs, opts);
  } catch (error) {
    return done('fail', `could not run the holdout cases: ${error instanceof Error ? error.message : String(error)}`);
  }
  const pairs = original.filter((c) => compared(c.outcome));
  if (pairs.length === 0) return done('fail', 'no holdout evidence: the original gave no comparable outcome on any holdout input');
  const mismatches = pairs.filter((c) => !outcomesEqual(c.outcome, actual.get(c.id)!));
  if (mismatches.length === 0) return done('pass', `${pairs.length}/${pairs.length} fresh cases near real usage match (seed ${seed})`, pairs.length);
  const lines = mismatches.slice(0, SHOWN_MISMATCHES).map((c) =>
    `${c.exportId} args ${shown(c.args)}: expected ${shown(c.outcome)}, actual ${shown(actual.get(c.id))}`);
  const more = mismatches.length - SHOWN_MISMATCHES;
  return done('fail', [
    `${mismatches.length} of ${pairs.length} fresh cases differ from the original (seed ${seed}):`,
    ...lines,
    ...(more > 0 ? [`… and ${more} more`] : []),
    'these inputs are near your real usage; make the replacement handle them',
  ].join('\n'), pairs.length);
}
