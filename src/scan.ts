import { readFileSync } from 'node:fs';

import { buildGraph, dependencyClosure, exclusiveClosure } from './graph.js';
import { defaultReturnsFunction } from './inputs/generate.js';
import { fetchMaintainers, mapPool } from './registry.js';
import type { DepGraph, ProjectInfo, ScanEntry, UsageSite } from './types.js';
import { isRootConfigFile, loadToolingContext, toolingReason, type ToolingContext } from './tooling.js';
import { scanUsage } from './usage.js';
import { formatBytes, paint, renderTable, truncate, type Column, type Style } from './util/term.js';

const MAX_EXCLUSIVE_BYTES = 5 * 1024 * 1024;
const MAX_EXPORT_IDS = 8;
/** Direct dependencies processed at once; each fetchMaintainers call has its own request pool. */
const ENTRY_CONCURRENCY = 4;
/** Resolved from the compiled module (`dist/src/scan.js`), so it works from a git checkout and an npm install. */
const DEFAULT_REPLACEMENTS = new URL('../../data/module-replacements.json', import.meta.url);
const NON_PROD_PATH = /^(?:examples?|tests?|__tests__|bench|benchmarks)\//i;

type Kind = ScanEntry['kind'];
type Status = ScanEntry['status'];
const STATUS_ORDER: Record<Status, number> = { candidate: 0, unused: 1, unsupported: 2 };

export interface ScanOptions {
  offline: boolean;
  /** Replacement hints file (`Record<string, string>`); defaults to the bundled snapshot. */
  replacementsFile?: string | URL;
}

/**
 * Package -> human hint for a native/lighter alternative. Keys starting with `_` (metadata) and
 * non-string values are skipped. A missing, unreadable or malformed file means no hints.
 */
export function loadReplacements(file: string | URL = DEFAULT_REPLACEMENTS): Record<string, string> {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return {};
  return Object.fromEntries(
    Object.entries(data).filter((pair): pair is [string, string] => !pair[0].startsWith('_') && typeof pair[1] === 'string'),
  );
}

/** payoff / effort, rounded to 2 decimals. */
export function score(e: Omit<ScanEntry, 'score'>): number {
  const payoff = e.exclusivePackages * 3 + e.exclusiveBytes / 102400 + e.installScripts * 10 + (e.maintainers ?? 0);
  const effort = 1 + e.exportIds.length * 2 + e.usageSites * 0.5;
  return Math.round((payoff / effort) * 100) / 100;
}

interface Facts {
  isNative: boolean; bytes: number; exportIds: string[]; usageSites: number;
  /** Every usage site is in a root-level tooling config file (R22). */
  configOnly: boolean;
  tooling: () => string | null;
}

/**
 * Status rules in order. A dependency nobody imports is only "unused" when no tooling use is detected (R21);
 * one imported only by root tooling config is unsupported (R22).
 */
function classify(facts: Facts): { status: Status; reason: string | null } {
  if (facts.isNative) return { status: 'unsupported', reason: 'native module' };
  if (facts.bytes > MAX_EXCLUSIVE_BYTES) return { status: 'unsupported', reason: 'too large for v1' };
  if (facts.exportIds.length > MAX_EXPORT_IDS) return { status: 'unsupported', reason: 'too many used exports for v1' };
  if (facts.usageSites === 0) {
    const tooling = facts.tooling();
    return tooling === null
      ? { status: 'unused', reason: 'not imported anywhere — uninstall it, then run your tests (it may be loaded by name at runtime)' }
      : { status: 'unsupported', reason: tooling };
  }
  if (facts.configOnly) return { status: 'unsupported', reason: 'used only by tooling config' };
  return { status: 'candidate', reason: null };
}

function sharedBy(graph: DepGraph, name: string): string | null {
  const targetId = directId(graph, name);
  for (const [other] of [...graph.direct.prod, ...graph.direct.dev]) {
    if (other === name) continue;
    if (dependencyClosure(graph, other).some((node) => node.id === targetId || node.name === name)) return other;
  }
  return null;
}

async function scanEntry(
  project: ProjectInfo, graph: DepGraph, tooling: ToolingContext, name: string, kind: Kind, sites: UsageSite[], hint: string | undefined, offline: boolean,
): Promise<ScanEntry> {
  const closure = exclusiveClosure(graph, name);
  const exclusiveBytes = closure.reduce((total, node) => total + node.sizeBytes, 0);
  const exportIds = [...new Set(sites.flatMap((site) => site.exportIds))].sort();
  const pkgDir = graph.nodes.get(directId(graph, name))!.dir;
  const classified = classify({
    isNative: closure.some((node) => node.isNative),
    bytes: exclusiveBytes,
    exportIds,
    usageSites: sites.length,
    configOnly: sites.length > 0 && sites.every((site) => isRootConfigFile(site.file)),
    tooling: () => toolingReason(tooling, name, pkgDir),
  });
  let reason = classified.reason;
  if (classified.status === 'candidate') {
    const notes: string[] = [];
    if (closure.length === 0) {
      notes.push(`shared: still required by ${sharedBy(graph, name) ?? 'another dependency'} — removing it saves nothing`);
    }
    if (sites.length > 0 && sites.every((site) => NON_PROD_PATH.test(site.file))) {
      notes.push('used only in examples/tests');
    }
    if (project.ts !== null && exportIds.length === 1 && exportIds[0] === '#default'
      && defaultReturnsFunction(project.ts, pkgDir, name, project.root)) {
      notes.push('factory — likely unsupported');
    }
    reason = notes.length > 0 ? notes.join('; ') : null;
  }
  const base = {
    name,
    kind,
    exclusivePackages: closure.length,
    exclusiveBytes,
    installScripts: closure.filter((node) => node.hasInstallScript).length,
    // Offline: the registry module is not touched at all.
    maintainers: offline ? null : await fetchMaintainers(closure, { offline: false }),
    usageSites: sites.length,
    exportIds,
    nativeAlternative: hint ?? null,
    status: classified.status,
    reason,
  };
  return { ...base, score: score(base) };
}

function directId(graph: DepGraph, name: string): string {
  return graph.direct.prod.get(name) ?? graph.direct.dev.get(name)!;
}

function compareEntries(a: ScanEntry, b: ScanEntry): number {
  return STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
    || (a.status === 'candidate' ? (b.exclusivePackages > 0 ? 1 : 0) - (a.exclusivePackages > 0 ? 1 : 0) || b.score - a.score : 0)
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/**
 * One entry per direct prod and dev dependency (excluding `depkill` itself), ranked by how worthwhile and easy
 * removal is: candidates with positive exclusive savings by score (desc), then 0-exclusive candidates, then unused,
 * then unsupported. With `offline`, the registry is never contacted and `maintainers` is null.
 */
export async function runScan(project: ProjectInfo, opts: ScanOptions): Promise<ScanEntry[]> {
  const graph = buildGraph(project.root, project.pkg);
  const direct: Array<[string, Kind]> = [
    ...[...graph.direct.prod.keys()].filter((name) => name !== 'depkill').map((name): [string, Kind] => [name, 'prod']),
    ...[...graph.direct.dev.keys()].filter((name) => name !== 'depkill').map((name): [string, Kind] => [name, 'dev']),
  ];
  const sitesByPkg = new Map<string, UsageSite[]>();
  for (const site of scanUsage(project, new Set(direct.map(([name]) => name)))) {
    sitesByPkg.set(site.pkg, [...(sitesByPkg.get(site.pkg) ?? []), site]);
  }
  const hints = loadReplacements(opts.replacementsFile);
  const tooling = loadToolingContext(project);
  const hintFor = (name: string): string | undefined => (Object.hasOwn(hints, name) ? hints[name] : undefined);
  const entries = await mapPool(direct, ENTRY_CONCURRENCY, ([name, kind]) =>
    scanEntry(project, graph, tooling, name, kind, sitesByPkg.get(name) ?? [], hintFor(name), opts.offline));
  return entries.sort(compareEntries);
}

const COLUMNS: Column[] = [
  { header: '#', align: 'right' },
  { header: 'package' },
  { header: 'kind' },
  { header: 'status' },
  { header: 'removes(pkgs)', align: 'right' },
  { header: 'size', align: 'right' },
  { header: 'scripts', align: 'right' },
  { header: 'maint', align: 'right' },
  { header: 'exports', align: 'right' },
  { header: 'score', align: 'right' },
];
const PACKAGE_COLUMN = 1;
const STATUS_COLUMN = 3;
const COLUMN_GAP = 2;
const MIN_PACKAGE_WIDTH = 12;
const STATUS_STYLE: Record<Status, Style> = { candidate: 'green', unused: 'yellow', unsupported: 'dim' };

/** Plain cells for each entry (package name untruncated). */
function plainRows(entries: ScanEntry[]): string[][] {
  return entries.map((e, i) => [
    String(i + 1), e.name, e.kind, e.status, String(e.exclusivePackages), formatBytes(e.exclusiveBytes),
    String(e.installScripts), e.maintainers === null ? '-' : String(e.maintainers), String(e.exportIds.length), e.score.toFixed(2),
  ]);
}

/** Widest the package column may be so the table fits in `width` columns. */
function packageWidth(rows: string[][], width: number): number {
  const others = COLUMNS.reduce((total, col, i) =>
    (i === PACKAGE_COLUMN ? total : total + Math.max(col.header.length, ...rows.map((row) => row[i]!.length))), 0);
  return Math.max(MIN_PACKAGE_WIDTH, width - others - COLUMN_GAP * (COLUMNS.length - 1));
}

/**
 * Human-readable scan result: the ranked table, alternative hints, reasons for non-candidates and the next step.
 * `width` bounds the table (long package names are truncated in the table only).
 */
export function renderScan(entries: ScanEntry[], opts: { color: boolean; width: number }): string {
  if (entries.length === 0) return 'No dependencies found in package.json.\n';
  const { color } = opts;
  const rows = plainRows(entries);
  const maxName = packageWidth(rows, opts.width);
  const styled = rows.map((row, i) => row.map((cell, col) => {
    if (col === PACKAGE_COLUMN) return paint('bold', truncate(cell, maxName), color);
    if (col === STATUS_COLUMN) return paint(STATUS_STYLE[entries[i]!.status], cell, color);
    return cell;
  }));
  const [header, ...body] = renderTable(COLUMNS, styled);
  const lines = [paint('dim', header!, color), ...body];

  const hinted = entries.filter((e) => e.nativeAlternative !== null);
  if (hinted.length > 0) {
    lines.push('', 'Alternatives (module-replacements):');
    for (const e of hinted) lines.push(`  ${e.name}: ${e.nativeAlternative}`);
  }
  const notes = entries.filter((e) => e.reason !== null);
  if (notes.length > 0) {
    lines.push('', 'Notes:');
    for (const e of notes) lines.push(`  ${e.name}: ${e.reason}`);
  }
  const candidates = entries.filter((e) => e.status === 'candidate');
  const next = candidates.find((e) => e.exclusivePackages > 0 && !(e.reason?.includes('used only in examples/tests') ?? false))
    ?? candidates.find((e) => e.exclusivePackages > 0)
    ?? candidates[0];
  lines.push('', next !== undefined
    ? `Next: depkill record ${paint('cyan', next.name, color)}`
    : 'No removal candidates found.');
  return `${lines.join('\n')}\n`;
}
