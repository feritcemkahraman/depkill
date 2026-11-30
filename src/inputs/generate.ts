// Type-driven input generation. `typescript` is a type-only import: the module comes from ProjectInfo.ts.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type * as TS from 'typescript';

import type { PackageJson, TsModule } from '../types.js';
import { findPackageDir, resolveExports } from '../util/exports.js';
import { readJson } from '../util/fs.js';
import { exportName, exportSubpath } from '../runtime/protocol.js';

export const CORPUS = {
  strings: ['', 'a', 'hello world', '  padded  ', 'ÜñíçødÉ', '🙂', '0', '-1', '1e3', 'null'],
  numbers: [0, -0, 1, -1, 1.5, NaN, Infinity, -Infinity, 9007199254740991, -2147483648],
  booleans: [true, false],
} as const;

/** 32-bit FNV-1a over the UTF-8 bytes of `text`. */
export function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(text, 'utf8')) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** mulberry32 PRNG: deterministic floats in [0, 1) for a 32-bit seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- locating declarations ----------

const LOOKUP_CONDITIONS: ReadonlySet<string> = new Set(['types', 'typings', 'node', 'import', 'require', 'default']);
const DECLARATION = /\.d\.[cm]?ts$/;

function firstExisting(candidates: string[]): string | null {
  return candidates.find((file) => existsSync(file)) ?? null;
}

/** `x.js` -> `x.d.ts`, `x.mjs` -> `x.d.mts` (or `.d.ts`), `x.cjs` -> `x.d.cts` (or `.d.ts`). */
function declarationFor(file: string): string | null {
  if (DECLARATION.test(file)) return existsSync(file) ? file : null;
  const base = file.replace(/\.[cm]?[jt]sx?$/, '');
  const ext = /\.mjs$/.test(file) ? ['.d.mts', '.d.ts'] : /\.cjs$/.test(file) ? ['.d.cts', '.d.ts'] : ['.d.ts'];
  return firstExisting([...ext.map((e) => base + e), join(file, 'index.d.ts')]);
}

function ownDeclarations(dir: string, manifest: PackageJson, subpath: string): string | null {
  if (manifest.exports !== undefined) {
    const target = resolveExports(manifest.exports, `.${subpath}`, LOOKUP_CONDITIONS);
    if (target !== null) return declarationFor(resolve(dir, target));
  }
  if (subpath === '') {
    const declared = manifest.types ?? manifest.typings;
    if (declared !== undefined) return declarationFor(resolve(dir, declared));
    return firstExisting([manifest.main ? declarationFor(resolve(dir, manifest.main)) : null, join(dir, 'index.d.ts')]
      .filter((f): f is string => f !== null));
  }
  const rel = subpath.slice(1).split('/');
  return firstExisting([`${join(dir, ...rel)}.d.ts`, join(dir, ...rel, 'index.d.ts')]);
}

/** Declaration file for `pkg + subpath`: the package's own types, else `@types/<pkg>`. */
export function findDeclarations(pkgDir: string, pkg: string, subpath: string, root: string): string | null {
  try {
    const own = ownDeclarations(pkgDir, readJson<PackageJson>(join(pkgDir, 'package.json')), subpath);
    if (own !== null) return own;
    const typesName = `@types/${pkg.startsWith('@') ? pkg.slice(1).replace('/', '__') : pkg}`;
    const typesDir = findPackageDir(typesName, root);
    return typesDir === null ? null : ownDeclarations(typesDir, readJson<PackageJson>(join(typesDir, 'package.json')), subpath);
  } catch {
    return null;
  }
}

// ---------- reading signatures ----------

/** What the types say about an export: callable with these parameter domains, a value, or not generatable. */
export type ExportShape =
  | { kind: 'function'; params: Array<{ values: unknown[]; optional: boolean }> | null }
  | { kind: 'value' };

function resolveAlias(ts: TsModule, checker: TS.TypeChecker, symbol: TS.Symbol): TS.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function exportSymbol(ts: TsModule, checker: TS.TypeChecker, sf: TS.SourceFile, name: string): TS.Symbol | null {
  const moduleSymbol = checker.getSymbolAtLocation(sf);
  if (moduleSymbol === undefined) return null;
  const named = checker.getExportsOfModule(moduleSymbol).find((s) => s.escapedName === name);
  if (named !== undefined) return resolveAlias(ts, checker, named);
  const exportEquals = moduleSymbol.exports?.get('export=' as TS.__String);
  if (exportEquals === undefined) return null;
  const target = resolveAlias(ts, checker, exportEquals);
  if (name === 'default') return target;
  return checker.getPropertyOfType(checker.getTypeOfSymbolAtLocation(target, sf), name) ?? null;
}

function isArrayType(ts: TsModule, checker: TS.TypeChecker, type: TS.Type): boolean {
  const viaChecker = (checker as { isArrayType?: (t: TS.Type) => boolean }).isArrayType;
  if (viaChecker) return viaChecker.call(checker, type);
  const name = type.getSymbol()?.getName();
  return (name === 'Array' || name === 'ReadonlyArray') && (type.flags & ts.TypeFlags.Object) !== 0;
}

function dedupe(values: unknown[]): unknown[] {
  const seen = new Set<string>();
  return values.filter((v) => {
    const key = Object.is(v, -0) ? '-0' : typeof v === 'number' ? `n${v}` : `${typeof v}:${JSON.stringify(v)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Values to try for a parameter type, or null when the type is outside the generatable set. */
function valuesOf(ts: TsModule, checker: TS.TypeChecker, type: TS.Type, allowArray: boolean): unknown[] | null {
  const f = type.flags;
  if (f & ts.TypeFlags.Boolean) return [...CORPUS.booleans];
  if (type.isUnion()) {
    const parts = type.types.map((member) => valuesOf(ts, checker, member, allowArray));
    if (parts.some((p) => p === null)) return null;
    const values = dedupe(parts.flat());
    const t = values.indexOf(true);
    const fl = values.indexOf(false);
    if (t !== -1 && fl !== -1 && fl < t) [values[t], values[fl]] = [false, true];
    return values;
  }
  if (f & ts.TypeFlags.String) return [...CORPUS.strings];
  if (f & ts.TypeFlags.Number) return [...CORPUS.numbers];
  if (type.isStringLiteral() || type.isNumberLiteral()) return [type.value];
  if (f & ts.TypeFlags.BooleanLiteral) return [checker.typeToString(type) === 'true'];
  if (f & ts.TypeFlags.Null) return [null];
  if (f & ts.TypeFlags.Undefined) return [undefined];
  if (allowArray && isArrayType(ts, checker, type)) {
    const [element] = checker.getTypeArguments(type as TS.TypeReference);
    const items = element === undefined ? null : valuesOf(ts, checker, element, false);
    if (items === null || items.length === 0) return null;
    const pick = (i: number): unknown => items[i % items.length];
    return [[], [pick(1)], [pick(1), pick(2), pick(3)]];
  }
  return null;
}

function shapeOf(ts: TsModule, checker: TS.TypeChecker, sf: TS.SourceFile, symbol: TS.Symbol): ExportShape {
  const signature = checker.getTypeOfSymbolAtLocation(symbol, sf).getCallSignatures()[0];
  if (signature === undefined) return { kind: 'value' };
  const params: Array<{ values: unknown[]; optional: boolean }> = [];
  for (const param of signature.getParameters()) {
    const decl = param.valueDeclaration;
    if (decl === undefined || !ts.isParameter(decl) || decl.dotDotDotToken) return { kind: 'function', params: null };
    const optional = decl.questionToken !== undefined || decl.initializer !== undefined;
    const values = valuesOf(ts, checker, checker.getTypeOfSymbolAtLocation(param, decl), true);
    const usable = optional ? values?.filter((v) => v !== undefined) : values;
    if (!usable || usable.length === 0) return { kind: 'function', params: null };
    params.push({ values: usable, optional });
  }
  return { kind: 'function', params };
}

/** I4: true when the package's `.d.ts` default export is callable and every call signature returns a function. */
export function defaultReturnsFunction(ts: TsModule, pkgDir: string, pkg: string, root: string): boolean {
  try {
    const dts = findDeclarations(pkgDir, pkg, '', root);
    if (dts === null) return false;
    const kinds = ts.ModuleResolutionKind as unknown as Record<string, number>;
    const program = ts.createProgram([dts], {
      noEmit: true, allowJs: false, skipLibCheck: true, types: [], lib: ['lib.es2020.d.ts'],
      target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS,
      moduleResolution: (kinds.Node10 ?? kinds.NodeJs) as TS.ModuleResolutionKind,
    });
    const sf = program.getSourceFile(dts);
    if (sf === undefined) return false;
    const checker = program.getTypeChecker();
    const symbol = exportSymbol(ts, checker, sf, 'default');
    if (symbol === null) return false;
    const signatures = checker.getTypeOfSymbolAtLocation(symbol, sf).getCallSignatures();
    if (signatures.length === 0) return false;
    const nullable = ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void;
    const returnsCallable = (t: TS.Type): boolean => {
      if (t.getCallSignatures().length > 0) return true;
      if (!t.isUnion()) return false;
      const members = t.types.filter((m) => (m.flags & nullable) === 0);
      return members.length > 0 && members.every((m) => m.getCallSignatures().length > 0);
    };
    return signatures.every((sig) => returnsCallable(sig.getReturnType()));
  } catch {
    return false;
  }
}

/**
 * Shape of each export id per the package's declarations (own `types`/`exports[*].types`/`index.d.ts`, or
 * `@types/*`). Ids without findable declarations are absent from the map. `#*` is never analysed.
 */
export function readShapes(ts: TsModule, pkgDir: string, pkg: string, root: string, exportIds: string[]): Map<string, ExportShape> {
  const files = new Map<string, string>();
  for (const id of exportIds) {
    const sub = exportSubpath(id);
    if (exportName(id) === '*' || files.has(sub)) continue;
    const file = findDeclarations(pkgDir, pkg, sub, root);
    if (file !== null) files.set(sub, file);
  }
  const shapes = new Map<string, ExportShape>();
  if (files.size === 0) return shapes;
  const kinds = ts.ModuleResolutionKind as unknown as Record<string, number>;
  const program = ts.createProgram([...new Set(files.values())], {
    noEmit: true, strict: true, skipLibCheck: true, types: [], lib: ['lib.es2020.d.ts'],
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS,
    moduleResolution: (kinds.Node10 ?? kinds.NodeJs) as TS.ModuleResolutionKind,
  });
  const checker = program.getTypeChecker();
  for (const id of exportIds) {
    const file = files.get(exportSubpath(id));
    const sf = file === undefined ? undefined : program.getSourceFile(file);
    if (sf === undefined || exportName(id) === '*') continue;
    const symbol = exportSymbol(ts, checker, sf, exportName(id));
    if (symbol !== null) shapes.set(id, shapeOf(ts, checker, sf, symbol));
  }
  return shapes;
}

// ---------- combinations ----------

/**
 * Argument lists for `params`: every arity from the required count up to all params, Cartesian product of the
 * parameter values. All of them when there are at most `max`; otherwise `max` distinct ones sampled with a
 * mulberry32 PRNG seeded by fnv1a(seedText).
 */
export function combinations(params: Array<{ values: unknown[]; optional: boolean }>, max: number, seedText: string): unknown[][] {
  if (max <= 0) return [];
  const required = params.reduce((n, p, i) => (p.optional ? n : i + 1), 0);
  const arities = Array.from({ length: params.length - required + 1 }, (_, i) => required + i);
  const countFor = (arity: number): number => params.slice(0, arity).reduce((n, p) => n * p.values.length, 1);
  const total = arities.reduce((n, arity) => n + countFor(arity), 0);
  const build = (indices: number[]): unknown[] => indices.map((v, i) => params[i]!.values[v]);

  if (total <= max) {
    const out: unknown[][] = [];
    for (const arity of arities) {
      const indices = new Array<number>(arity).fill(0);
      for (let n = 0; n < countFor(arity); n += 1) {
        out.push(build(indices));
        for (let i = arity - 1; i >= 0; i -= 1) {
          indices[i] = (indices[i]! + 1) % params[i]!.values.length;
          if (indices[i] !== 0) break;
        }
      }
    }
    return out;
  }

  const random = mulberry32(fnv1a(seedText));
  const seen = new Set<string>();
  const out: unknown[][] = [];
  for (let attempts = 0; out.length < max && attempts < max * 100; attempts += 1) {
    let pick = random() * total;
    const arity = arities.find((a) => (pick -= countFor(a)) < 0) ?? arities[arities.length - 1]!;
    const indices = Array.from({ length: arity }, (_, i) => Math.floor(random() * params[i]!.values.length));
    const key = indices.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(build(indices));
  }
  return out;
}
