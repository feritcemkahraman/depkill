import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { readRecordedCases } from './check.js';
import { caseChecks, findImporters, noImportsLeft, wiredCheck } from './gate.js';
import { resolveReplacementFiles } from './replacement.js';
import { DepkillError, type GateCheck, type GateResult, type ProjectInfo } from './types.js';
import { readJson, stateDir } from './util/fs.js';
import { paint } from './util/term.js';

export interface VerifyPackageResult {
  pkg: string;
  pass: boolean;
  checks: GateCheck[];
}

export interface VerifyResult {
  pass: boolean;
  packages: VerifyPackageResult[];
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

function removedCheck(pkg: string, current: ProjectInfo['pkg']): GateCheck {
  const still = DEP_FIELDS.filter((field) => Object.hasOwn(current[field] ?? {}, pkg));
  return still.length === 0
    ? { name: 'removed', status: 'pass', detail: `${pkg} is not in package.json` }
    : { name: 'removed', status: 'fail', detail: `${pkg} is still in ${still.join(', ')}` };
}

function readPassedGate(file: string): GateResult | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = readJson<Partial<GateResult>>(file);
    return parsed !== null && typeof parsed === 'object' && parsed.pass === true && typeof parsed.pkg === 'string'
      ? (parsed as GateResult)
      : null;
  } catch {
    return null;
  }
}

export function discoverGatedPackages(project: ProjectInfo, filterPkg?: string): string[] {
  const rootState = stateDir(project.root);
  if (filterPkg !== undefined) {
    const gate = readPassedGate(join(stateDir(project.root, filterPkg), 'gate.json'));
    if (gate === null) {
      throw new DepkillError(`No passing gate found for "${filterPkg}"; run depkill gate ${filterPkg} first.`);
    }
    return [filterPkg];
  }
  if (!existsSync(rootState)) {
    throw new DepkillError('No gated removals found in .depkill/; run depkill gate <pkg> first.');
  }
  const pkgs: string[] = [];
  for (const entry of readdirSync(rootState, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'baseline' || entry.name.startsWith('.')) continue;
    const gate = readPassedGate(join(rootState, entry.name, 'gate.json'));
    if (gate !== null) pkgs.push(gate.pkg);
  }
  if (pkgs.length === 0) {
    throw new DepkillError('No gated removals found in .depkill/; run depkill gate <pkg> first.');
  }
  return [...new Set(pkgs)].sort();
}

/**
 * Re-verifies gated removals against their pinned `cases.jsonl`, `accepted.json`, replacement files,
 * removal from `package.json`, absence of package imports, and wiring (`wired`).
 */
export async function runVerify(project: ProjectInfo, opts: { pkg?: string } = {}): Promise<VerifyResult> {
  const pkgs = discoverGatedPackages(project, opts.pkg);
  const packages: VerifyPackageResult[] = [];
  for (const pkg of pkgs) {
    const cases = readRecordedCases(project, pkg);
    const files = resolveReplacementFiles(project, pkg);
    const replayed = await caseChecks(project, pkg, cases);
    const importers = findImporters(project, files);
    const checks: GateCheck[] = [
      ...replayed.checks,
      removedCheck(pkg, project.pkg),
      noImportsLeft(project, pkg),
      wiredCheck(project, files, importers),
    ];
    packages.push({ pkg, pass: checks.every((c) => c.status !== 'fail'), checks });
  }
  return { pass: packages.every((p) => p.pass), packages };
}

export function renderVerify(result: VerifyResult, opts: { color: boolean }): string {
  const { color } = opts;
  const lines: string[] = [];
  for (const entry of result.packages) {
    if (entry.pass) {
      const real = entry.checks.find((c) => c.name === 'cases-real')?.detail ?? 'verified';
      lines.push(`${paint('green', '✓', color)} ${entry.pkg}  ${real}`);
    } else {
      lines.push(`${paint('red', '✗', color)} ${entry.pkg}`);
      for (const failed of entry.checks.filter((c) => c.status === 'fail')) {
        lines.push(`  ${paint('red', '✗', color)} ${failed.name}: ${failed.detail.split('\n')[0]}`);
      }
    }
  }
  const passed = result.packages.filter((p) => p.pass).length;
  const total = result.packages.length;
  lines.push('', `Verified ${passed}/${total} removed ${total === 1 ? 'dependency' : 'dependencies'}.`);
  return `${lines.join('\n')}\n`;
}
