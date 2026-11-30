// `card`: after `gate` passed, measure the project before (the baseline record kept) and after (now) with clean temp
// installs, and render the shareable card, the README badge and a markdown report. Only gate results that still
// match the files they judged are counted (R37), and the evidence line names every caveat (R36).
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { badgeValue, driftCaveat, evidenceLine, headline, maintainersMeasured, prodRows, statRows, ungatedCaveat, type CardInput, type RemovedPackage } from './card/format.js';
import { renderBadge, renderCard } from './card/svg.js';
import { readRecordedCases } from './check.js';
import { computeGateFingerprint } from './gate.js';
import { dependencyClosure } from './graph.js';
import { measureProject, type MeasuredInstall, type MeasureOptions } from './measure.js';
import { DepkillError, type Case, type DepGraph, type GateResult, type PackageJson, type PackageManager, type ProjectInfo } from './types.js';
import { pkgSafe, readJson, stateDir } from './util/fs.js';
import { scanUsage } from './usage.js';

export { evidenceLine, formatCardBytes, type CardInput, type RemovedPackage } from './card/format.js';
export { escapeXml, renderBadge, renderCard } from './card/svg.js';

export interface CardOptions {
  offline: boolean;
  /** Progress, skipped packages and the summary. Default: none. */
  log?: (text: string) => void;
  /** Measures one manifest directory (tests). Default: measureProject (a clean temp install). */
  measure?: (manifestDir: string, pm: PackageManager, opts: MeasureOptions) => Promise<MeasuredInstall>;
}

const FILES = { card: 'card.svg', badge: 'badge.svg', report: 'report.md' } as const;
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
/** Fingerprint key of the root package.json (root-relative path). */
const ROOT_MANIFEST = 'package.json';
const NOT_MEASURED = 'maintainers not measured (offline, or an npm registry request failed)';

const stale = (pkg: string): string => `gate result is stale or edited — re-run depkill gate ${pkg}`;
const notPassed = (pkg: string): string => `gate has not passed — re-run depkill gate ${pkg}`;

/**
 * I2: the first direct dependency whose closure still contains `name` (prod checked before dev).
 * Dev-only hits are labelled `(dev)`; differing found versions are shown (e.g. `dep (dev, 1.0.6)`).
 */
export function stillInstalledVia(graph: DepGraph, name: string, removedVersion?: string): string | null {
  for (const dep of graph.direct.prod.keys()) {
    const hit = dependencyClosure(graph, dep).find((node) => node.name === name);
    if (hit !== undefined) return removedVersion !== undefined && hit.version !== removedVersion ? `${dep} (${hit.version})` : dep;
  }
  for (const dep of graph.direct.dev.keys()) {
    const hit = dependencyClosure(graph, dep).find((node) => node.name === name);
    if (hit !== undefined) return removedVersion !== undefined && hit.version !== removedVersion ? `${dep} (dev, ${hit.version})` : `${dep} (dev)`;
  }
  return null;
}

/**
 * I1: package versions added, removed or changed between `before` and `after` outside the closures of
 * `removedDirect` (gated + un-gated removals). Sorted human-readable entries.
 */
export function detectDrift(before: DepGraph, after: DepGraph, removedDirect: Set<string>): string[] {
  const removedClosure = new Set<string>();
  for (const name of removedDirect) {
    if (!before.direct.prod.has(name) && !before.direct.dev.has(name)) continue;
    for (const node of dependencyClosure(before, name)) removedClosure.add(`${node.name}@${node.version}`);
  }
  const versionsOf = (graph: DepGraph): Map<string, Set<string>> => {
    const map = new Map<string, Set<string>>();
    for (const node of graph.nodes.values()) {
      const set = map.get(node.name) ?? new Set<string>();
      set.add(node.version);
      map.set(node.name, set);
    }
    return map;
  };
  const bMap = versionsOf(before);
  const aMap = versionsOf(after);
  const names = [...new Set([...bMap.keys(), ...aMap.keys()])].sort();
  const out: string[] = [];
  for (const name of names) {
    const bSet = bMap.get(name) ?? new Set<string>();
    const aSet = aMap.get(name) ?? new Set<string>();
    const added = [...aSet].filter((v) => !bSet.has(v)).sort();
    const removed = [...bSet].filter((v) => !aSet.has(v) && !removedClosure.has(`${name}@${v}`)).sort();
    if (removed.length === 1 && added.length === 1) {
      out.push(`${name}: ${removed[0]} → ${added[0]}`);
    } else {
      for (const v of added) out.push(`+${name}@${v}`);
      for (const v of removed) out.push(`-${name}@${v}`);
    }
  }
  return out.sort();
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function isGateResult(value: unknown): value is GateResult {
  if (value === null || typeof value !== 'object') return false;
  const g = value as Partial<GateResult>;
  const fingerprint = g.fingerprint as unknown;
  return typeof g.pkg === 'string' && typeof g.pass === 'boolean' && typeof g.sandboxed === 'boolean'
    && count(g.realCases) && count(g.generatedCases) && count(g.holdoutCases) && count(g.acceptedMismatches)
    && fingerprint !== null && typeof fingerprint === 'object' && Object.values(fingerprint).every((v) => typeof v === 'string')
    && Array.isArray(g.checks) && g.checks.every((c: unknown) => c !== null && typeof c === 'object'
      && typeof (c as { name?: unknown }).name === 'string' && typeof (c as { status?: unknown }).status === 'string');
}

/** R51: did `gate` skip its check named `name`? */
const skippedCheck = (gate: GateResult, name: string): boolean => gate.checks.some((c) => c.name === name && c.status === 'skipped');

/**
 * R49: the replacement files and cases.jsonl must match; the root package.json entry is ignored, because removing the
 * next package changes it (the removal itself is re-verified by stillRemoved).
 */
function sameFingerprint(a: Record<string, string>, b: Record<string, string>): boolean {
  const entries = (f: Record<string, string>): string => JSON.stringify(Object.entries(f)
    .filter(([path]) => path !== ROOT_MANIFEST)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return entries(a) === entries(b);
}

/** R49: the gate's `removed` and `no-imports-left` checks, re-run now. Returns why the package is back, or null. */
function stillRemoved(project: ProjectInfo, pkg: string): string | null {
  const fields = DEP_FIELDS.filter((field) => Object.hasOwn(project.pkg[field] ?? {}, pkg));
  if (fields.length > 0) return `${pkg} is in ${fields.join(', ')} of package.json again — re-run depkill gate ${pkg}`;
  const sites = scanUsage(project, new Set([pkg]));
  if (sites.length > 0) return `${pkg} is imported again at ${sites.map((s) => `${s.file}:${s.line}`).join(', ')} — re-run depkill gate ${pkg}`;
  return null;
}

const compared = (c: Case): boolean => c.outcome.kind === 'return' || c.outcome.kind === 'throw';

/**
 * R37/R49: a gate result counts only when it passed, its fingerprint (replacement files and cases.jsonl) matches
 * the files now, its real/generated counts match the fingerprinted cases.jsonl, and the package is still absent
 * from package.json and from every import. Returns the reason when it does not count.
 */
function judge(project: ProjectInfo, dirName: string, file: string): { gate: GateResult } | { reason: string } {
  const label = dirName.replace('__', '/');
  let gate: unknown;
  try {
    gate = readJson<unknown>(file);
  } catch {
    return { reason: stale(label) };
  }
  if (!isGateResult(gate)) return { reason: stale(label) };
  try {
    if (pkgSafe(gate.pkg) !== dirName) return { reason: stale(label) };
  } catch {
    return { reason: stale(label) };
  }
  if (!gate.pass) return { reason: notPassed(gate.pkg) };
  try {
    if (!sameFingerprint(gate.fingerprint, computeGateFingerprint(project, gate.pkg))) return { reason: stale(gate.pkg) };
    const cases = readRecordedCases(project, gate.pkg).filter(compared);
    const real = cases.filter((c) => c.source !== 'generated').length;
    if (real !== gate.realCases || cases.length - real !== gate.generatedCases) return { reason: stale(gate.pkg) };
  } catch (error) {
    if (!(error instanceof DepkillError)) throw error;
    return { reason: stale(gate.pkg) };
  }
  const back = stillRemoved(project, gate.pkg);
  return back === null ? { gate } : { reason: back };
}

/** Every `.depkill/<pkg-safe>/gate.json`, judged; counted results sorted by package name. */
export function gatedPackages(project: ProjectInfo): { counted: GateResult[]; excluded: Array<{ pkg: string; reason: string }> } {
  const dir = stateDir(project.root);
  const counted: GateResult[] = [];
  const excluded: Array<{ pkg: string; reason: string }> = [];
  if (!existsSync(dir)) return { counted, excluded };
  const names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const name of names) {
    const file = join(dir, name, 'gate.json');
    if (!existsSync(file)) continue;
    const verdict = judge(project, name, file);
    if ('gate' in verdict) counted.push(verdict.gate);
    else excluded.push({ pkg: name.replace('__', '/'), reason: verdict.reason });
  }
  counted.sort((a, b) => (a.pkg < b.pkg ? -1 : a.pkg > b.pkg ? 1 : 0));
  return { counted, excluded };
}

/** Markdown inline text (never at a line start): backslash-escapes emphasis, code, link and table syntax; entity-escapes HTML. */
function md(text: string): string {
  return text.replace(/[\\`*_[\]|]/g, (ch) => `\\${ch}`).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Inline code span; a package name never holds a backtick, but an installed manifest's name is not ours to trust. */
function code(name: string): string {
  return `\`${name.replace(/[`\r\n]/g, '')}\``;
}

/** Markdown report: removed packages, a before/after table, the evidence line, notes and the badge snippet. */
export function renderReport(input: CardInput): string {
  const [packages, nodeModules, ...rest] = statRows(input);
  const [prodPackages, prodNodeModules] = prodRows(input);
  const rows = [packages!, prodPackages!, nodeModules!, prodNodeModules!, ...rest];
  const notes = [...(input.notes ?? []), ...(maintainersMeasured(input) ? [] : [NOT_MEASURED])];
  return [
    `# depkill report: ${md(input.projectName)}`,
    '',
    `${headline(input)}:`,
    '',
    ...input.removed.map((r) => `- ${code(r.name)}${r.stillInstalledVia === null ? '' : ` (still via ${code(r.stillInstalledVia)})`}`),
    '',
    '| | before | after | change |',
    '| --- | ---: | ---: | ---: |',
    ...rows.map((row) => `| ${row.label} | ${row.before} | ${row.after} | ${row.delta} |`),
    '',
    ...ungatedSection(input),
    ...driftSection(input),
    evidenceLine(input),
    '',
    'Measured with clean temp installs (install scripts off) of `.depkill/baseline/` (before) and the current package.json and lockfile (after).',
    ...(notes.length > 0 ? ['', 'Notes:', '', ...notes.map((note) => `- ${note}`)] : []),
    '',
    // This file lives in .depkill/: the card is linked relative to it, the README snippet relative to the root.
    `![depkill card](${FILES.card})`,
    '',
    '## Badge',
    '',
    'Add to your README:',
    '',
    '```markdown',
    `![depkill: ${badgeValue(input.removed.length)}](.depkill/${FILES.badge})`,
    '```',
    '',
  ].join('\n');
}

/** R50: the caveat and every un-gated removal, or nothing. */
function ungatedSection(input: CardInput): string[] {
  const caveat = ungatedCaveat(input);
  if (caveat === null) return [];
  return [caveat, '', 'Removed without a depkill gate (included in the totals):', '', ...input.ungatedRemovals.map((name) => `- ${code(name)}`), ''];
}

/** I1: the drift caveat and every non-depkill dependency change, or nothing. */
function driftSection(input: CardInput): string[] {
  const caveat = driftCaveat(input);
  if (caveat === null) return [];
  return [caveat, '', 'Dependency changes not made by depkill (included in the totals):', '', ...(input.drift ?? []).map((item) => `- ${code(item)}`), ''];
}

function summary(input: CardInput, written: string[]): string {
  const rows = statRows(input);
  const width = Math.max(...rows.map((row) => row.label.length));
  const removed = input.removed.map((r) => (r.stillInstalledVia === null ? r.name : `${r.name} (still via ${r.stillInstalledVia})`));
  return [
    '',
    `${headline(input)}: ${removed.join(', ')}`,
    '',
    ...rows.map((row) => `  ${row.label.padEnd(width)}  ${row.value} (${row.delta})`),
    ...(maintainersMeasured(input) ? [] : [`  ${NOT_MEASURED}`]),
    ...[ungatedCaveat(input), driftCaveat(input)].filter((line): line is string => line !== null).map((line) => `  ${line}`),
    '',
    evidenceLine(input),
    ...(input.notes ?? []).map((note) => `Note: ${note}`),
    '',
    ...written.map((file) => `Wrote ${file}`),
    `README badge: ![depkill: ${badgeValue(input.removed.length)}](.depkill/${FILES.badge})`,
    '',
  ].join('\n');
}

/** Root `dependencies`, `devDependencies` and `optionalDependencies` names (R50). */
function directNames(pkg: PackageJson): Set<string> {
  return new Set([pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].flatMap((deps) => Object.keys(deps ?? {})));
}

/** R50: direct dependencies of the baseline that are gone now and have no counted gate, sorted. */
export function ungatedRemovals(baseline: PackageJson, current: PackageJson, gated: Set<string>): string[] {
  const now = directNames(current);
  return [...directNames(baseline)].filter((name) => !now.has(name) && !gated.has(name)).sort();
}

function readBaseline(file: string): PackageJson {
  try {
    return readJson<PackageJson>(file);
  } catch (error) {
    throw new DepkillError(`${error instanceof Error ? error.message : String(error)} (the baseline is written by the first depkill record)`);
  }
}

function readMetaVersion(project: ProjectInfo, pkg: string): string | undefined {
  const file = join(stateDir(project.root, pkg), 'meta.json');
  if (!existsSync(file)) return undefined;
  try {
    const meta = readJson<{ version?: unknown }>(file);
    return typeof meta?.version === 'string' ? meta.version : undefined;
  } catch {
    return undefined;
  }
}

function realSourceCounts(project: ProjectInfo, counted: GateResult[]): { callsite: number; agent: number } {
  let callsite = 0;
  let agent = 0;
  for (const gate of counted) {
    for (const c of readRecordedCases(project, gate.pkg).filter(compared)) {
      if (c.source === 'callsite') callsite += 1;
      else if (c.source === 'agent') agent += 1;
    }
  }
  return { callsite, agent };
}

const sum = (gates: GateResult[], key: 'realCases' | 'generatedCases' | 'holdoutCases' | 'acceptedMismatches'): number =>
  gates.reduce((total, gate) => total + gate[key], 0);

/**
 * Counts the packages whose gate passed and still matches (gatedPackages; others are logged with the reason),
 * measures `.depkill/baseline/` (before) and the project (after) with clean installs, and writes
 * `.depkill/card.svg`, `.depkill/badge.svg` and `.depkill/report.md`. Removals since the baseline without a counted
 * gate are disclosed (R50). DepkillError (exit 2) when no package counts or the baseline is missing or malformed.
 */
export async function runCard(project: ProjectInfo, opts: CardOptions): Promise<CardInput> {
  const log = opts.log ?? ((): void => {});
  const { counted, excluded } = gatedPackages(project);
  for (const { pkg, reason } of excluded) log(`Skipped ${pkg}: ${reason}\n`);
  if (counted.length === 0) throw new DepkillError('no gated packages yet: run depkill gate <pkg> until it passes, then depkill card.');
  const state = stateDir(project.root);
  const baseline = join(state, 'baseline');
  if (!existsSync(join(baseline, 'package.json'))) {
    throw new DepkillError('no baseline (.depkill/baseline/package.json) to measure "before" from: re-run depkill record.');
  }
  const ungated = ungatedRemovals(readBaseline(join(baseline, 'package.json')), project.pkg, new Set(counted.map((gate) => gate.pkg)));
  const measure = opts.measure ?? measureProject;
  const measureOpts = { offline: opts.offline, configDir: project.root };
  log('Measuring before: clean install of .depkill/baseline/ …\n');
  const before = await measure(baseline, project.pm, measureOpts);
  log('Measuring after: clean install of the current package.json …\n');
  const after = await measure(project.root, project.pm, measureOpts);

  const removed: RemovedPackage[] = counted.map((gate) => ({
    name: gate.pkg,
    stillInstalledVia: stillInstalledVia(after.graph, gate.pkg, readMetaVersion(project, gate.pkg)),
  }));
  const realCounts = realSourceCounts(project, counted);
  const drift = detectDrift(before.graph, after.graph, new Set([...counted.map((g) => g.pkg), ...ungated]));
  const input: CardInput = {
    before: before.measurement,
    after: after.measurement,
    removed,
    realCases: sum(counted, 'realCases'),
    callsiteCases: realCounts.callsite,
    agentCases: realCounts.agent,
    generatedCases: sum(counted, 'generatedCases'),
    holdoutCases: sum(counted, 'holdoutCases'),
    acceptedMismatches: sum(counted, 'acceptedMismatches'),
    sandboxed: counted.every((gate) => gate.sandboxed),
    testsSkipped: counted.some((gate) => skippedCheck(gate, 'tests')),
    holdoutSkipped: counted.some((gate) => skippedCheck(gate, 'holdout')),
    typecheckSkipped: counted.some((gate) => skippedCheck(gate, 'typecheck')),
    projectName: project.pkg.name ?? basename(project.root),
    ungatedRemovals: ungated,
    drift,
    notes: [
      ...(before.withoutLockfile ? ['before: measured without lockfile'] : []),
      ...(after.withoutLockfile ? ['after: measured without lockfile'] : []),
    ],
  };
  const outputs: Array<[string, string]> = [
    [FILES.card, renderCard(input)],
    [FILES.badge, renderBadge(removed.length)],
    [FILES.report, renderReport(input)],
  ];
  for (const [name, content] of outputs) writeFileSync(join(state, name), content);
  log(summary(input, outputs.map(([name]) => join('.depkill', name))));
  return input;
}
