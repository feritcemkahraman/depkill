// Entry point of the isolated child process spawned by runner.ts: `node child.js <request.json>`.
// Loads the package (or a replacement file), executes each case twice, and reports one protocol line per
// step on stdout. Everything the package itself prints is diverted to stderr.
import { readFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { decode, encode, outcomesEqual } from '../serialize.js';
import type { CaseInput, Encoded, Outcome, PackageJson } from '../types.js';
import { findPackageDir, IMPORT_CONDITIONS, resolveExports } from '../util/exports.js';
import { findTag, liveValueReason, opaqueCtor } from './inspect.js';
import { lockDownForReplacement } from './lockdown.js';
import { exportName, moduleKey, PROTOCOL_PREFIX, type ChildMessage, type ChildRequest, type ChildTarget, type ExportKind } from './protocol.js';

type Send = (message: ChildMessage) => Promise<void>;
type Module = Record<string, unknown>;
type Loaded = { ok: true; mod: Module } | { ok: false; error: string };

/** Keeps the real stdout for protocol lines and points `process.stdout.write` (and so console.log) at stderr. */
function takeOverStdout(): Send {
  const protocolWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  // The leading newline ends any partial line the package wrote straight to fd 1.
  // Waiting for the write callback means the line has left this process before the next step can hang.
  return (message) => new Promise((done) => {
    protocolWrite(`\n${PROTOCOL_PREFIX}${JSON.stringify(message)}\n`, () => done());
  });
}

function errorMessage(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return '<unreadable error>';
  }
}

/** Entry file of `name + subpath`: CommonJS resolution first, then the `exports` map's import conditions. */
function resolvePackageEntry(name: string, subpath: string, resolveFrom: string): string {
  const specifier = name + subpath;
  let firstError: unknown = null;
  try {
    const resolved = createRequire(join(resolveFrom, 'package.json')).resolve(specifier);
    if (isAbsolute(resolved) && !isBuiltin(resolved)) return resolved;
    // A bare result is a Node builtin shadowing the npm package of the same name: find the package itself.
  } catch (error) {
    firstError = error; // e.g. ERR_PACKAGE_PATH_NOT_EXPORTED for import-only exports
  }
  const dir = findPackageDir(name, resolveFrom);
  if (dir === null) throw firstError ?? new Error(`Cannot find package "${name}" from ${resolveFrom}`);
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as PackageJson;
  if (manifest.exports !== undefined) {
    const target = resolveExports(manifest.exports, `.${subpath}`, IMPORT_CONDITIONS);
    if (target === null) throw firstError ?? new Error(`"${specifier}" is not exported by ${join(dir, 'package.json')}`);
    return resolve(dir, target);
  }
  // No exports map: main / index resolution against the package directory itself.
  return createRequire(join(dir, 'package.json')).resolve(join(dir, ...subpath.split('/').filter((part) => part !== '')));
}

function createLoader(target: ChildTarget, send: Send): (exportId: string) => Promise<Loaded> {
  const cache = new Map<string, Loaded>();
  return async (exportId) => {
    const key = moduleKey(target, exportId);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    await send({ t: 'load', subpath: key });
    let loaded: Loaded;
    try {
      const file = target.kind === 'file' ? target.path : resolvePackageEntry(target.name, key, target.resolveFrom);
      loaded = { ok: true, mod: (await import(pathToFileURL(file).href)) as Module };
    } catch (error) {
      loaded = { ok: false, error: errorMessage(error) };
    }
    cache.set(key, loaded);
    return loaded;
  };
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/**
 * Transpiled ES modules in CommonJS (`exports.__esModule = true; exports.default = fn`): `import()` yields
 * `module.exports` as the default, but every consumer (TS/Babel `__importDefault`, bundlers) uses
 * `exports.default`, so that is the default export.
 */
function interopDefault(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const exportsObject = value as Module;
  return exportsObject.__esModule === true && Object.hasOwn(exportsObject, 'default') ? exportsObject.default : value;
}

/**
 * The export and the `this` a project call would use: `#default` is the default export (or the namespace when
 * there is none; `exports.default` for transpiled CJS), `#*` the namespace, other names the named export or a
 * property of the default export (CommonJS `module.exports`, which then is also `this`), or of a transpiled
 * CJS module's `exports.default` object. `value` undefined means the export does not exist (R26).
 *
 * `strict` (replacement files, R28): those interop fallbacks model how the project consumed the ORIGINAL, but
 * the project will `import` the replacement directly, so only what that import yields counts: `#default` is
 * `mod.default` exactly, `#name` is `mod[name]` exactly.
 */
function lookup(mod: Module, name: string, strict: boolean): { value: unknown; thisArg: unknown } {
  if (name === '*') return { value: mod, thisArg: undefined };
  if (strict) {
    if (name === 'default') return { value: mod.default, thisArg: undefined };
    const own = mod[name];
    const holder = mod.default;
    // CommonJS `exports.f` is also `module.exports.f`; a `pkg.f()` call has `module.exports` as `this`.
    return { value: own, thisArg: own !== undefined && isObjectLike(holder) && (holder as Module)[name] === own ? holder : undefined };
  }
  if (name === 'default') return { value: 'default' in mod ? interopDefault(mod.default) : mod, thisArg: undefined };
  const holder = mod.default;
  const own = mod[name];
  if (own !== undefined) {
    return { value: own, thisArg: isObjectLike(holder) && (holder as Module)[name] === own ? holder : undefined };
  }
  const member = isObjectLike(holder) ? (holder as Module)[name] : undefined;
  if (member !== undefined) return { value: member, thisArg: holder };
  const inner = interopDefault(holder);
  if (inner !== holder && isObjectLike(inner)) return { value: (inner as Module)[name], thisArg: inner };
  return { value: undefined, thisArg: holder };
}

function thenOf(value: unknown): ((...args: unknown[]) => unknown) | null {
  if (!isObjectLike(value)) return null;
  try {
    const then = (value as { then?: unknown }).then;
    return typeof then === 'function' ? (then as (...args: unknown[]) => unknown) : null;
  } catch {
    return null;
  }
}

function thrownOutcome(thrown: unknown): Outcome {
  const e = encode(thrown);
  if (e !== null && typeof e === 'object' && !Array.isArray(e) && typeof e.$err === 'string' && typeof e.message === 'string') {
    return { kind: 'throw', name: e.$err, message: e.message };
  }
  return { kind: 'throw', name: 'NonError', message: JSON.stringify(e) };
}

type Settled = { status: 'fulfilled'; value: unknown } | { status: 'rejected'; reason: unknown } | { status: 'timeout' };

function settle(thenable: unknown, timeoutMs: number): Promise<Settled> {
  return new Promise((done) => {
    const timer = setTimeout(() => done({ status: 'timeout' }), timeoutMs);
    Promise.resolve(thenable).then(
      (value) => { clearTimeout(timer); done({ status: 'fulfilled', value }); },
      (reason: unknown) => { clearTimeout(timer); done({ status: 'rejected', reason }); },
    );
  });
}

/**
 * `return` outcome, unless the raw result is live (stream/emitter/timer), encodes to an opaque value, or (for
 * calls) contains a function: `{ $fn: name }` only records a name, so any same-named function would match (R25).
 * `snapshot` results (non-callable exports read with no arguments, including `#*`) may contain functions.
 */
function returnOutcome(raw: unknown, value: Encoded, args: unknown[], snapshot: boolean): Outcome {
  const live = liveValueReason(raw, 'returns') ?? liveValueReason(args, 'leaves in its arguments');
  if (live !== null) return { kind: 'unsupported', reason: live };
  const argsAfter = encode(args) as Encoded[];
  const opaque = opaqueCtor(value) ?? opaqueCtor(argsAfter);
  if (opaque !== null) return { kind: 'unsupported', reason: `opaque value ${opaque}` };
  if (!snapshot && (findTag(value, '$fn') !== null || findTag(argsAfter, '$fn') !== null)) {
    return { kind: 'unsupported', reason: 'returns a function' };
  }
  return { kind: 'return', value, argsAfter };
}

/**
 * One execution. Async results are tagged (`{ $async: 'fulfilled', value }` / `{ $async: 'rejected', reason }`)
 * so a promise never compares equal to the plain value or a synchronous throw.
 */
async function execute(mod: Module, c: CaseInput, timeoutMs: number, strict: boolean): Promise<Outcome> {
  const args = decode(c.args) as unknown[];
  let raw: unknown;
  let snapshot = false;
  try {
    const { value, thisArg } = lookup(mod, exportName(c.exportId), strict);
    // A missing export must never "return undefined": a replacement lacking it would match an undefined original.
    if (value === undefined) return { kind: 'unsupported', reason: 'export not found' };
    if (typeof value === 'function') {
      // Arguments decode functions to no-op stubs whose calls are never observed: no evidence either way.
      if (findTag(c.args, '$fn') !== null) return { kind: 'unsupported', reason: 'takes a function argument' };
      raw = Reflect.apply(value, thisArg, args);
    } else {
      if (args.length > 0) return { kind: 'unsupported', reason: 'export is not callable' };
      raw = value;
      snapshot = true;
    }
  } catch (error) {
    return thrownOutcome(error);
  }
  if (thenOf(raw) === null) return returnOutcome(raw, encode(raw), args, snapshot);
  const settled = await settle(raw, timeoutMs);
  if (settled.status === 'timeout') return { kind: 'unsupported', reason: 'timeout (promise never settled)' };
  if (settled.status === 'fulfilled') {
    return returnOutcome(settled.value, { $async: 'fulfilled', value: encode(settled.value) }, args, snapshot);
  }
  return returnOutcome(settled.reason, { $async: 'rejected', reason: encode(settled.reason) }, args, snapshot);
}

/** Runs a case twice (announcing each pass); differing outcomes are nondeterministic. */
async function runCase(mod: Module, c: CaseInput, timeoutMs: number, strict: boolean, send: Send): Promise<Outcome> {
  await send({ t: 'run', id: c.id, pass: 1 });
  const first = await execute(mod, c, timeoutMs, strict);
  if (first.kind === 'unsupported') return first;
  await send({ t: 'run', id: c.id, pass: 2 });
  const second = await execute(mod, c, timeoutMs, strict);
  if (second.kind === 'unsupported') return second;
  return outcomesEqual(first, second) ? first : { kind: 'nondeterministic' };
}

function kindOf(mod: Module, exportId: string, strict: boolean): ExportKind {
  try {
    return typeof lookup(mod, exportName(exportId), strict).value === 'function' ? 'function' : 'value';
  } catch {
    return 'value';
  }
}

async function main(): Promise<void> {
  const requestPath = process.argv[2];
  if (requestPath === undefined) throw new Error('usage: child.js <request.json>');
  const request = JSON.parse(readFileSync(requestPath, 'utf8')) as ChildRequest;
  const send = takeOverStdout();
  // Stray async errors from package code must not kill the remaining cases.
  process.on('uncaughtException', (error) => process.stderr.write(`depkill child: uncaught ${errorMessage(error)}\n`));
  process.on('unhandledRejection', (reason) => process.stderr.write(`depkill child: unhandled rejection ${errorMessage(reason)}\n`));
  // R33: a replacement may not reach the original package, other code or the network (never applied to originals).
  if (request.target.kind === 'file') lockDownForReplacement(request.target.path, request.root);
  const load = createLoader(request.target, send);
  const strict = request.target.kind === 'file';
  for (const c of request.cases) {
    const loaded = await load(c.exportId);
    if (request.mode === 'probe') {
      await send({ t: 'run', id: c.id, pass: 1 });
      await send({ t: 'kind', id: c.id, kind: loaded.ok ? kindOf(loaded.mod, c.exportId, strict) : 'unloadable' });
      continue;
    }
    const outcome: Outcome = loaded.ok
      ? await runCase(loaded.mod, c, request.caseTimeoutMs, strict, send)
      : { kind: 'unsupported', reason: `cannot load module: ${loaded.error}` };
    await send({ t: 'done', id: c.id, outcome });
  }
  // Package handles (servers, intervals) must not keep the child alive.
  process.exit(0);
}

main().catch((error: unknown) => {
  process.stderr.write(`depkill child failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(70);
});
