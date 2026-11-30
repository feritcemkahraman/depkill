// Numbers and words shared by the card, the badge, the report and the terminal summary, so all four always agree.
import type { Measurement } from '../types.js';

export interface RemovedPackage {
  name: string;
  /** A direct dependency that still pulls the package into node_modules after the removal, or null. */
  stillInstalledVia: string | null;
}

/** Everything the card shows: measured numbers and the evidence of the counted gate results. */
export interface CardInput {
  before: Measurement;
  after: Measurement;
  removed: RemovedPackage[];
  realCases: number;
  /** I3: real-usage breakdown between call-site and agent-written inputs. */
  callsiteCases?: number;
  agentCases?: number;
  generatedCases: number;
  /** R36: fresh holdout cases compared (sum over the counted gates). */
  holdoutCases: number;
  /** R36: generated mismatches accepted in accepted.json (sum). */
  acceptedMismatches: number;
  /** R36: every counted gate replayed inside Node's --permission sandbox. */
  sandboxed: boolean;
  /** R51: some counted gate skipped its `tests` check (--skip-tests or no test script). */
  testsSkipped: boolean;
  /** R51: some counted gate skipped its `holdout` check. */
  holdoutSkipped: boolean;
  /** m5: some counted gate skipped its `typecheck` check. */
  typecheckSkipped?: boolean;
  projectName: string;
  /**
   * R50: direct dependencies in the baseline but not in package.json now, without a counted gate (e.g. `npm uninstall`
   * of an unused package). Their savings are in the before/after totals, so the card says so.
   */
  ungatedRemovals: string[];
  /** I1: package additions/upgrades/removals between before and after graphs outside removed closures. */
  drift?: string[];
  /** Caveats about how the numbers were measured (e.g. "before: measured without lockfile"). */
  notes?: string[];
}

export interface StatRow {
  label: string;
  before: string;
  after: string;
  /** `before → after`. */
  value: string;
  /** `−23`, `+5` or `±0` (bytes formatted like the values). */
  delta: string;
}

const MINUS = '−';
const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

/** One decimal below 10, whole numbers from 10 (a value that rounds to 10.0 drops the decimal). */
function scaled(value: number, unit: string): string {
  const tenth = Math.round(value * 10) / 10;
  return tenth < 10 ? `${tenth.toFixed(1)} ${unit}` : `${Math.round(value)} ${unit}`;
}

/** `500 B`, `1.5 KB`, `500 KB`, `1.5 MB`, `50 MB`, `3.0 GB` (1024-based). */
export function formatCardBytes(bytes: number): string {
  if (bytes < KB) return `${bytes} B`;
  if (bytes < MB) return scaled(bytes / KB, 'KB');
  if (bytes < GB) return scaled(bytes / MB, 'MB');
  return scaled(bytes / GB, 'GB');
}

function delta(before: number, after: number, format: (n: number) => string): string {
  const diff = after - before;
  if (diff === 0) return '±0';
  return `${diff < 0 ? MINUS : '+'}${format(Math.abs(diff))}`;
}

function row(label: string, before: number, after: number, format: (n: number) => string = String): StatRow {
  const [from, to] = [format(before), format(after)];
  return { label, before: from, after: to, value: `${from} → ${to}`, delta: delta(before, after, format) };
}

const UNITS: ReadonlyArray<readonly [string, number]> = [['GB', GB], ['MB', MB], ['KB', KB]];

/**
 * A size row. When the change is smaller than the display step but rounding puts the two sizes on different steps
 * (43.51 MB → 43.45 MB as "44 MB → 43 MB"), both get one more decimal in the larger size's unit.
 */
function bytesRow(label: string, before: number, after: number): StatRow {
  const plain = row(label, before, after, formatCardBytes);
  const larger = Math.max(before, after);
  const unit = UNITS.find(([, size]) => larger >= size);
  if (plain.before === plain.after || unit === undefined) return plain;
  const [name, size] = unit;
  const decimals = Math.round((larger / size) * 10) / 10 < 10 ? 1 : 0; // as scaled()
  if (Math.abs(after - before) >= size / 10 ** decimals) return plain;
  const [from, to] = [before, after].map((n) => `${(n / size).toFixed(decimals + 1)} ${name}`) as [string, string];
  return { ...plain, before: from, after: to, value: `${from} → ${to}` };
}

/** True when both maintainer counts were measured (the maintainers block is shown only then). */
export function maintainersMeasured(input: CardInput): boolean {
  return input.before.maintainers !== null && input.after.maintainers !== null;
}

/** The card's stat blocks: packages, node_modules, install scripts and (when measured) maintainers you trust. */
export function statRows(input: CardInput): StatRow[] {
  const { before, after } = input;
  return [
    row('packages', before.packages, after.packages),
    bytesRow('node_modules', before.bytes, after.bytes),
    row('install scripts', before.installScripts, after.installScripts),
    ...(maintainersMeasured(input) ? [row('maintainers you trust', before.maintainers!, after.maintainers!)] : []),
  ];
}

/** The report's extra rows (production-only numbers). */
export function prodRows(input: CardInput): StatRow[] {
  const { before, after } = input;
  return [row('production packages', before.prodPackages, after.prodPackages), bytesRow('production node_modules', before.prodBytes, after.prodBytes)];
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function headline(input: CardInput): string {
  return `Removed ${plural(input.removed.length, 'dependency', 'dependencies')}`;
}

/**
 * R36: `Proven by {real} real-usage cases + {generated} generated + {holdout} fresh holdout cases · gate passed`,
 * then ` · {n} accepted mismatches` when any were accepted, ` · unsandboxed run` when any gate ran unsandboxed, and
 * (R51) ` · tests skipped` / ` · holdout skipped` when any counted gate skipped that check.
 */
export function evidenceLine(input: CardInput): string {
  const realLabel = input.callsiteCases !== undefined && input.agentCases !== undefined
    ? `${input.realCases} real-usage cases (${input.callsiteCases} call-site, ${input.agentCases} agent-written)`
    : `${input.realCases} real-usage cases`;
  const parts = [`Proven by ${realLabel} + ${input.generatedCases} generated + ${input.holdoutCases} fresh holdout cases`, 'gate passed'];
  if (input.acceptedMismatches > 0) parts.push(plural(input.acceptedMismatches, 'accepted mismatch', 'accepted mismatches'));
  if (!input.sandboxed) parts.push('unsandboxed run');
  if (input.testsSkipped) parts.push('tests skipped');
  if (input.holdoutSkipped) parts.push('holdout skipped');
  if (input.typecheckSkipped) parts.push('typecheck skipped');
  return parts.join(' · ');
}

const SHOWN_UNGATED = 3;

/** R50: `Totals also include {k} removal(s) without a depkill gate: B, C` (3 names, then "and K more"), or null. */
export function ungatedCaveat(input: CardInput): string | null {
  const names = input.ungatedRemovals;
  if (names.length === 0) return null;
  const more = names.length - SHOWN_UNGATED;
  const shown = `${names.slice(0, SHOWN_UNGATED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  return `Totals also include ${plural(names.length, 'removal', 'removals')} without a depkill gate: ${shown}`;
}

/** I1: `Totals also include {k} dependency change(s) not made by depkill (additions/removals/version changes)`, or null. */
export function driftCaveat(input: CardInput): string | null {
  const drift = input.drift ?? [];
  if (drift.length === 0) return null;
  return `Totals also include ${plural(drift.length, 'dependency change', 'dependency changes')} not made by depkill (additions/removals/version changes)`;
}

/** `−23 deps` / `−1 dep`. */
export function badgeValue(removedCount: number): string {
  return `${MINUS}${removedCount} ${removedCount === 1 ? 'dep' : 'deps'}`;
}
