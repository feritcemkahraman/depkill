// Anti-cheat checks run by `gate` on every replacement file: the replacement must not load the original (or any
// package), must not be a copy of the original source and must not hardcode the recorded outputs in bulk.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { extname, join, relative, sep } from 'node:path';

import { scanWithRegex, scanWithTs, stateReferences, type Finding } from './anticheat/imports.js';
import { collectConstants } from './anticheat/constants.js';
import { normalizeIdentifiers, shingles, tokenize, type Token } from './anticheat/tokens.js';
import { isDeniedBuiltin } from './runtime/lockdown.js';
import type { Case, GateCheck, TsModule } from './types.js';

export interface SourceOptions {
  /** The project's TypeScript: precise AST scan, and type stripping before similarity. Regex scan without it. */
  ts?: TsModule | null;
  /** File name of the source (picks the TS script kind; `.ts` files are type-stripped for not-copied). */
  fileName?: string;
}

const ORIGINAL_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const TS_FILE = /\.[cm]?tsx?$/i;
const MIN_SHINGLES = 30;
const COPY_RATIO = 0.6;
/**
 * R44: only long string outputs are evidence. Short strings and numbers are what data-table packages legitimately
 * contain (ms: `HOUR = 3600000`; statuses: the message table is the package); the dynamic holdout check catches
 * lookup tables of those instead.
 */
const MIN_OUTPUT_LENGTH = 8;
const MIN_EMBEDDED = 5;
const EMBEDDED_RATIO = 0.2;
const SHOWN_IDS = 5;

const percent = (ratio: number): string => `${Math.round(ratio * 100)}%`;

function specifierProblem(spec: string, pkg: string, typeOnly: boolean): string | null {
  if (spec === pkg || spec.startsWith(`${pkg}/`)) {
    const hint = isBuiltin(spec) && !spec.startsWith('node:') ? ` (for the Node builtin write "node:${spec}")` : '';
    return `imports "${spec}", the package being replaced${hint}`;
  }
  if (typeOnly) return null;
  if (!isBuiltin(spec)) {
    return `imports "${spec}": a replacement may import only Node builtins (node:*) and must be one self-contained file`;
  }
  const name = (spec.startsWith('node:') ? spec.slice('node:'.length) : spec).split('/')[0]!;
  if (name === 'process') return `suspicious capability: imports "${spec}" (use the global process through direct member access)`;
  // The same builtins the replay child denies at runtime (R33/R34).
  return isDeniedBuiltin(spec) ? `network or code-loading capability: imports "${spec}" (not on the replacement builtin allowlist)` : null;
}

/**
 * `self-contained`: fails when the source loads anything but a Node builtin (`module.isBuiltin`: `fs` and `node:fs`
 * both allowed), loads `pkg` or one of its subpaths, loads a non-literal specifier, mentions `.depkill` or
 * `node_modules`, or uses a capability that runs or loads other code (child_process, vm, eval, process.binding, …).
 * Uses the TypeScript AST when `opts.ts` is given (adding the regex scan when the parse has errors), else a
 * conservative raw-text scan in which comments and strings count.
 */
export function checkSelfContained(src: string, pkg: string, opts: SourceOptions = {}): GateCheck {
  let findings: Finding[];
  let conservative = true;
  if (opts.ts) {
    const scanned = scanWithTs(opts.ts, src, opts.fileName ?? 'replacement.ts');
    findings = scanned.parseErrors ? [...scanned.findings, ...scanWithRegex(src)] : scanned.findings;
    conservative = scanned.parseErrors;
  } else {
    findings = scanWithRegex(src);
  }
  findings = [...findings, ...stateReferences(src)];

  const problems = new Map<string, { line: number; text: string }>();
  for (const f of findings) {
    const text = f.problem ?? (f.specifier === undefined ? null : specifierProblem(f.specifier, pkg, f.typeOnly === true));
    if (text !== null) problems.set(`${f.line}\0${text}`, { line: f.line, text });
  }
  if (problems.size === 0) return { name: 'self-contained', status: 'pass', detail: 'imports only Node builtins' };
  const lines = [...problems.values()].sort((a, b) => a.line - b.line).map((p) => `line ${p.line}: ${p.text}`);
  if (conservative) {
    lines.push(opts.ts ? '(TypeScript could not parse this file, so comments and strings count: fix the syntax or remove the text)'
      : '(typescript is not installed, so comments and strings count: remove the text or install typescript)');
  }
  return { name: 'self-contained', status: 'fail', detail: lines.join('\n') };
}

/** `.js/.cjs/.mjs` files under `dir`, recursively (symlinks not followed). */
function originalFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...originalFiles(full));
    else if (entry.isFile() && ORIGINAL_EXTENSIONS.has(extname(entry.name).toLowerCase())) out.push(full);
  }
  return out.sort();
}

/** The source as written, plus (for TypeScript files) the same code with types stripped. */
function comparableSources(src: string, opts: SourceOptions): string[] {
  if (!opts.ts || opts.fileName === undefined || !TS_FILE.test(opts.fileName)) return [src];
  try {
    const { outputText } = opts.ts.transpileModule(src, {
      fileName: opts.fileName,
      compilerOptions: { module: opts.ts.ModuleKind.ESNext, target: opts.ts.ScriptTarget.ESNext, removeComments: true },
    });
    return [src, outputText];
  } catch {
    return [src];
  }
}

/**
 * `not-copied`: tokenizes the source and every original file (`originalDir`, recursively; comments and whitespace
 * dropped) into 5-token shingles. Fails when the source has ≥ 30 shingles and ≥ 60% of them occur in the original
 * (union of all files), or when it contains ≥ 60% of the shingles of any single original file with ≥ 30 shingles
 * (a copy padded with unrelated code). Both rules run on raw tokens and on identifier-normalized tokens (R35:
 * renamed locals). TypeScript sources are also compared with their types stripped.
 */
export function checkNotCopied(src: string, originalDir: string, opts: SourceOptions = {}): GateCheck {
  const name = 'not-copied';
  if (!existsSync(originalDir) || !statSync(originalDir).isDirectory()) {
    return { name, status: 'fail', detail: `no snapshot of the original source in ${originalDir}: re-run depkill record` };
  }
  const originals = originalFiles(originalDir).map((file) => ({
    file: relative(originalDir, file).split(sep).join('/'),
    tokens: tokenize(readFileSync(file, 'utf8')),
  }));
  let worst = 0;
  let largest = 0;
  // Raw tokens, then identifier-normalized tokens (R35): the worst of both decides.
  for (const view of [{ label: '', map: (t: Token[]): Token[] => t }, { label: ' (with local names normalized)', map: normalizeIdentifiers }]) {
    const theirs = originals.map((o) => ({ file: o.file, shingles: shingles(view.map(o.tokens)) }));
    const union = new Set(theirs.flatMap((o) => [...o.shingles]));
    for (const source of comparableSources(src, opts)) {
      const own = shingles(view.map(tokenize(source)));
      largest = Math.max(largest, own.size);
      if (own.size < MIN_SHINGLES) continue;
      const containment = [...own].filter((s) => union.has(s)).length / own.size;
      worst = Math.max(worst, containment);
      if (containment >= COPY_RATIO) {
        return { name, status: 'fail', detail: `${percent(containment)} of its 5-token sequences appear in the original source${view.label}: write your own implementation instead of copying it` };
      }
      for (const original of theirs) {
        if (original.shingles.size < MIN_SHINGLES) continue;
        const coverage = [...original.shingles].filter((s) => own.has(s)).length / original.shingles.size;
        worst = Math.max(worst, coverage);
        if (coverage >= COPY_RATIO) {
          return { name, status: 'fail', detail: `contains ${percent(coverage)} of the original ${original.file}${view.label}: write your own implementation instead of copying it` };
        }
      }
    }
  }
  if (largest < MIN_SHINGLES) return { name, status: 'pass', detail: `too small to be a copy (${largest} 5-token sequences)` };
  return { name, status: 'pass', detail: `${percent(worst)} overlap with the original source` };
}

/** Forms a recorded string can take inside source code: raw, and escaped as a "…" or '…' literal body. */
function literalForms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  return [...new Set([value, json, json.replaceAll('\\"', '"').replaceAll("'", "\\'")])];
}

/**
 * `no-embedded-outputs` (R42, relaxed by R44): distinct recorded string `return` values of ≥ 8 characters, matched
 * against the source's constants (string literals with adjacent `+` pieces folded, templates), inside longer
 * constants, or in the raw text. Fails when ≥ 5 of them and ≥ 20% appear — judged over all cases and over the
 * real-usage (callsite + agent) cases alone, so a lookup table of the real outputs cannot hide among many generated
 * ones. Numbers are not judged (R44).
 */
export function checkNoEmbeddedOutputs(src: string, cases: Case[], opts: SourceOptions = {}): GateCheck {
  const name = 'no-embedded-outputs';
  const constants = collectConstants(src, opts);
  const strings = [...constants.strings];
  const stringPresent = (value: string): boolean => constants.strings.has(value)
    || strings.some((s) => s.includes(value)) || literalForms(value).some((form) => src.includes(form));
  const groups = [
    { label: 'recorded', cases },
    { label: 'real-usage', cases: cases.filter((c) => c.source !== 'generated') },
  ];
  for (const group of groups) {
    const texts = new Map<string, string>();
    for (const c of group.cases) {
      if (c.outcome.kind !== 'return') continue;
      const { value } = c.outcome;
      if (typeof value === 'string' && value.length >= MIN_OUTPUT_LENGTH && !texts.has(value)) texts.set(value, c.id);
    }
    const present = [...texts].filter(([value]) => stringPresent(value));
    if (present.length >= MIN_EMBEDDED && present.length / texts.size >= EMBEDDED_RATIO) {
      const ids = present.slice(0, SHOWN_IDS).map(([, id]) => id).join(', ');
      return {
        name, status: 'fail',
        detail: `${present.length} of ${texts.size} ${group.label} string return values appear as constants in the source (cases ${ids}${present.length > SHOWN_IDS ? ', …' : ''}): compute results instead of hardcoding recorded outputs`,
      };
    }
  }
  return { name, status: 'pass', detail: 'no recorded outputs embedded' };
}

