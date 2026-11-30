import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as TS from 'typescript';

import { combinations, readShapes, type ExportShape } from './inputs/generate.js';
import type { ExportKind } from './runtime/protocol.js';
import { exportName } from './runtime/protocol.js';
import { encode } from './serialize.js';
import { DepkillError, type CaseInput, type CaseSource, type Encoded, type ProjectInfo, type TsModule, type UsageSite } from './types.js';
import { findPackageDir } from './util/exports.js';
import { stateDir } from './util/fs.js';
import { parseSpecifier } from './usage.js';
import { scriptKind } from './usage/ts.js';

const AGENT_LOADER = fileURLToPath(new URL('./runtime/agent-inputs.js', import.meta.url));
const AGENT_TIMEOUT_MS = 30_000;
const EXPORT_ID = /^(\/[^#]+)?#.+$/;

export interface InputOptions {
  /** Cap on generated cases per export. */
  maxGenerated: number;
  /** Runtime kinds from `probeExports`; decides constant capture without relying on declarations. */
  exportKinds?: Record<string, ExportKind>;
}

interface RawInput { exportId: string; args: Encoded[]; }

// ---------- callsite ----------

const NOT_LITERAL = Symbol('not literal');

function unwrap(ts: TsModule, node: TS.Expression): TS.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression?.(current)) {
    current = (current as TS.ParenthesizedExpression).expression;
  }
  return current;
}

function propertyKey(ts: TsModule, name: TS.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return String(Number(name.text));
  return null;
}

/** Value of a literal expression (strings, numbers incl. negative, booleans, null, undefined, arrays, objects). */
function literal(ts: TsModule, node: TS.Expression): unknown {
  const e = unwrap(ts, node);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isNumericLiteral(e)) return Number.isNaN(Number(e.text)) ? NOT_LITERAL : Number(e.text);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) {
    return Number.isNaN(Number(e.operand.text)) ? NOT_LITERAL : -Number(e.operand.text);
  }
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (e.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isIdentifier(e) && e.text === 'undefined') return undefined;
  if (ts.isArrayLiteralExpression(e)) {
    const items = e.elements.map((el) => (ts.isSpreadElement(el) || ts.isOmittedExpression(el) ? NOT_LITERAL : literal(ts, el)));
    return items.includes(NOT_LITERAL) ? NOT_LITERAL : items;
  }
  if (ts.isObjectLiteralExpression(e)) {
    const out: Record<string, unknown> = {};
    for (const prop of e.properties) {
      const key = ts.isPropertyAssignment(prop) ? propertyKey(ts, prop.name) : null;
      if (key === null || key === '__proto__') return NOT_LITERAL; // `__proto__:` sets the prototype, not a key
      const value = literal(ts, (prop as TS.PropertyAssignment).initializer);
      if (value === NOT_LITERAL) return NOT_LITERAL;
      out[key] = value;
    }
    return out;
  }
  return NOT_LITERAL;
}

/** `require('<spec>')` with a string literal: its specifier, else null. */
function requiredSpecifier(ts: TsModule, node: TS.Expression): string | null {
  const e = unwrap(ts, node);
  if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression) || e.expression.text !== 'require') return null;
  const [arg] = e.arguments;
  return e.arguments.length === 1 && arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : null;
}

/** Local names bound to the package: callable bindings -> export id, object bindings (namespaces, require results) -> subpath. */
function packageBindings(ts: TsModule, sf: TS.SourceFile, subpathOf: (spec: string) => string | null) {
  const callable = new Map<string, string>();
  const objects = new Map<string, string>();
  const bindWhole = (name: string, sub: string): void => {
    callable.set(name, `${sub}#default`);
    objects.set(name, sub);
  };
  const visit = (node: TS.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      const sub = subpathOf(node.moduleSpecifier.text);
      const clause = node.importClause;
      if (sub !== null && clause) {
        // A default import is callable (`_()`) and, for CommonJS / object defaults, a member holder (`_.get()` -> `#get`).
        if (clause.name) bindWhole(clause.name.text, sub);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) objects.set(bindings.name.text, sub);
        else if (bindings) {
          for (const el of bindings.elements) if (!el.isTypeOnly) callable.set(el.name.text, `${sub}#${(el.propertyName ?? el.name).text}`);
        }
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteral(node.moduleReference.expression) && !node.isTypeOnly) {
      const sub = subpathOf(node.moduleReference.expression.text);
      if (sub !== null) bindWhole(node.name.text, sub);
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const spec = requiredSpecifier(ts, node.initializer);
      const sub = spec === null ? null : subpathOf(spec);
      if (sub !== null && ts.isIdentifier(node.name)) bindWhole(node.name.text, sub);
      else if (sub !== null && ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const key = el.propertyName ? propertyKey(ts, el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : null;
          if (!el.dotDotDotToken && key !== null && ts.isIdentifier(el.name)) callable.set(el.name.text, `${sub}#${key}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { callable, objects };
}

/** Literal-argument calls of package bindings in one source file, in source order. */
function callsInFile(ts: TsModule, file: string, pkg: string): RawInput[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
  const subpathOf = (spec: string): string | null => {
    const parsed = parseSpecifier(spec);
    return parsed !== null && parsed.pkg === pkg ? parsed.subpath : null;
  };
  const { callable, objects } = packageBindings(ts, sf, subpathOf);
  const memberOf = (object: TS.Expression, member: string): string | null => {
    const target = unwrap(ts, object);
    if (ts.isIdentifier(target) && objects.has(target.text)) return `${objects.get(target.text)}#${member}`;
    const spec = requiredSpecifier(ts, target);
    const sub = spec === null ? null : subpathOf(spec);
    return sub === null ? null : `${sub}#${member}`;
  };
  const exportIdOf = (callee: TS.Expression): string | null => {
    const e = unwrap(ts, callee);
    if (ts.isIdentifier(e)) return callable.get(e.text) ?? null;
    if (ts.isPropertyAccessExpression(e)) return memberOf(e.expression, e.name.text);
    if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) return memberOf(e.expression, e.argumentExpression.text);
    const spec = requiredSpecifier(ts, e);
    const sub = spec === null ? null : subpathOf(spec);
    return sub === null ? null : `${sub}#default`;
  };
  const found: RawInput[] = [];
  const visit = (node: TS.Node): void => {
    if (ts.isCallExpression(node)) {
      const exportId = exportIdOf(node.expression);
      const args = exportId === null ? [] : node.arguments.map((arg) => (ts.isSpreadElement(arg) ? NOT_LITERAL : literal(ts, arg)));
      if (exportId !== null && !args.includes(NOT_LITERAL)) found.push({ exportId, args: encode(args) as Encoded[] });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function callsiteInputs(ts: TsModule, root: string, pkg: string, sites: UsageSite[]): RawInput[] {
  const files = [...new Set(sites.filter((s) => s.pkg === pkg).map((s) => s.file))];
  const seen = new Set<string>();
  return files.flatMap((rel) => callsInFile(ts, join(root, ...rel.split('/')), pkg)).filter((input) => {
    const key = `${input.exportId}\u0000${JSON.stringify(input.args)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------- agent ----------

/** Argument lists from `.depkill/<pkg-safe>/inputs.mjs` (default export `{ [exportId]: unknown[][] }`), loaded in a child process. */
function agentInputs(root: string, pkg: string): RawInput[] {
  const file = join(stateDir(root, pkg), 'inputs.mjs');
  if (!existsSync(file)) return [];
  const dir = mkdtempSync(join(tmpdir(), 'depkill-inputs-'));
  const out = join(dir, 'inputs.json');
  try {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [AGENT_LOADER, file, out], {
      cwd: root, env, timeout: AGENT_TIMEOUT_MS, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, encoding: 'utf8',
    });
    if (result.error !== undefined || result.status !== 0 || !existsSync(out)) {
      const why = result.error?.message ?? (result.signal !== null ? `killed (${result.signal}), timeout ${AGENT_TIMEOUT_MS}ms?` : `exit code ${result.status}`);
      throw new DepkillError(`Cannot load ${file}: ${why}`);
    }
    const parsed = JSON.parse(readFileSync(out, 'utf8')) as { inputs?: Record<string, Encoded[][]>; error?: string };
    if (parsed.error !== undefined || parsed.inputs === undefined) throw new DepkillError(`Invalid ${file}: ${parsed.error ?? 'no inputs'}`);
    return Object.entries(parsed.inputs).flatMap(([exportId, lists]) => {
      if (!EXPORT_ID.test(exportId)) {
        throw new DepkillError(`Invalid ${file}: "${exportId}" is not an export id (use "#default", "#name" or "/sub#name").`);
      }
      return lists.map((args) => ({ exportId, args }));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- assembly ----------

function shapesFor(project: ProjectInfo, pkg: string, exportIds: string[]): Map<string, ExportShape> {
  const dir = project.ts === null ? null : findPackageDir(pkg, project.root);
  if (project.ts === null || dir === null) return new Map();
  try {
    return readShapes(project.ts, dir, pkg, project.root, exportIds);
  } catch {
    return new Map(); // unreadable declarations only cost generated evidence
  }
}

/**
 * Inputs to record for `pkg`, ids `"<source>-<exportId>-<n>"`:
 * - `callsite` (needs TS): literal-argument calls of package bindings in the files of `sites`, deduplicated;
 * - `agent`: `.depkill/<pkg-safe>/inputs.mjs`, if present (malformed file: DepkillError, exit 2);
 * - `generated` (needs TS): argument lists from the declared parameter types, at most `maxGenerated` per export;
 *   plus one zero-argument constant capture for each used non-function export that got no other input
 *   (non-function per `exportKinds`, or per the declarations when no kinds are given; `#*` always is).
 */
export function collectInputs(project: ProjectInfo, pkg: string, sites: UsageSite[], opts: InputOptions): CaseInput[] {
  const used = [...new Set(sites.filter((s) => s.pkg === pkg).flatMap((s) => s.exportIds))].sort();
  const cases: CaseInput[] = [];
  const counters = new Map<string, number>();
  const add = (source: CaseSource, { exportId, args }: RawInput): void => {
    const key = `${source}-${exportId}`;
    const n = counters.get(key) ?? 0;
    counters.set(key, n + 1);
    cases.push({ id: `${key}-${n}`, exportId, source, args });
  };

  if (project.ts !== null) callsiteInputs(project.ts, project.root, pkg, sites).forEach((input) => add('callsite', input));
  agentInputs(project.root, pkg).forEach((input) => add('agent', input));

  const shapes = shapesFor(project, pkg, used);
  const kindOf = (id: string): ExportKind | undefined => opts.exportKinds?.[id];
  for (const exportId of used) {
    const shape = shapes.get(exportId);
    if (exportName(exportId) === '*' || kindOf(exportId) === 'value' || kindOf(exportId) === 'unloadable') continue;
    if (shape?.kind !== 'function' || shape.params === null) continue;
    for (const args of combinations(shape.params, opts.maxGenerated, exportId)) add('generated', { exportId, args: encode(args) as Encoded[] });
  }
  for (const exportId of used) {
    if (cases.some((c) => c.exportId === exportId)) continue;
    const kind = kindOf(exportId);
    const isValue = kind !== undefined ? kind === 'value' : exportName(exportId) === '*' || shapes.get(exportId)?.kind === 'value';
    if (isValue) add('generated', { exportId, args: [] });
  }
  return cases;
}
