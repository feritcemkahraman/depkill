import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeExports, runCases, type ChildTarget } from '../src/runner.js';
import type { CaseInput, Encoded } from '../src/types.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-')));

after(() => rmSync(scratch, { recursive: true, force: true }));

const pkg = (name: string): ChildTarget => ({ kind: 'package', name, resolveFrom: fixture });

function input(id: string, exportId: string, args: Encoded[]): CaseInput {
  return { id, exportId, source: 'agent', args };
}

/** A `kind: 'file'` target for a module written into the scratch directory. */
function fileTarget(name: string, source: string): ChildTarget {
  const path = join(scratch, name);
  writeFileSync(path, source);
  return { kind: 'file', path };
}

/** A `kind: 'package'` target for a CommonJS package `name` (main index.js) installed under the scratch directory. */
function scratchPackage(name: string, source: string): ChildTarget {
  const dir = join(scratch, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), source);
  return { kind: 'package', name, resolveFrom: scratch };
}

const ESMODULE_CJS = [
  "'use strict';",
  "Object.defineProperty(exports, '__esModule', { value: true });",
  'exports.default = function twice(x) { return x * 2; };',
  "exports.label = 'L';",
].join('\n');

// --- brief cases --------------------------------------------------------------------------------

test('CJS default export: return value and argsAfter', async () => {
  const cases = await runCases(pkg('pad-left-lite'), [input('a', '#default', ['5', 3, '0'])]);
  assert.equal(cases.length, 1);
  assert.deepEqual(cases[0], {
    id: 'a', exportId: '#default', source: 'agent', args: ['5', 3, '0'],
    outcome: { kind: 'return', value: '005', argsAfter: ['5', 3, '0'] },
  });
});

test('ESM-only package: named export and subpath default export', async () => {
  const cases = await runCases(pkg('esm-only-lite'), [
    input('s', '#slug', ['Hello World']),
    input('g', '/sub#default', [{ a: { b: 1 } }, 'a.b']),
  ]);
  assert.deepEqual(cases.map((c) => c.outcome), [
    { kind: 'return', value: 'hello-world', argsAfter: ['Hello World'] },
    { kind: 'return', value: 1, argsAfter: [{ a: { b: 1 } }, 'a.b'] },
  ]);
});

test('thrown errors are recorded by name and message', async () => {
  const [c] = await runCases(pkg('is-odd-lite'), [input('x', '#default', ['x'])]);
  assert.deepEqual(c!.outcome, { kind: 'throw', name: 'TypeError', message: 'expected a number' });
});

test('a synchronous hang is a timeout and later cases still run', async () => {
  const cases = await runCases(pkg('esm-only-lite'), [
    input('h', '#hang', []),
    input('s', '#slug', ['Hello World']),
  ], { caseTimeoutMs: 300 });
  assert.equal(cases[0]!.outcome.kind, 'unsupported');
  assert.match((cases[0]!.outcome as { reason: string }).reason, /timeout/);
  assert.deepEqual(cases[1]!.outcome, { kind: 'return', value: 'hello-world', argsAfter: ['Hello World'] });
});

test('a never-settling promise is a timeout', async () => {
  const [c] = await runCases(pkg('esm-only-lite'), [input('n', '#never', [])], { caseTimeoutMs: 300 });
  assert.equal(c!.outcome.kind, 'unsupported');
  assert.match((c!.outcome as { reason: string }).reason, /timeout/);
});

test('differing results across the two runs are nondeterministic', async () => {
  const [c] = await runCases(pkg('esm-only-lite'), [input('r', '#rand', [])]);
  assert.deepEqual(c!.outcome, { kind: 'nondeterministic' });
});

// --- protocol robustness -----------------------------------------------------------------------

test('package output on stdout does not corrupt the protocol', async () => {
  const target = fileTarget('noisy.mjs', [
    "import { writeSync } from 'node:fs';",
    "console.log('{\"id\":\"fake\",\"outcome\":{\"kind\":\"return\",\"value\":0}}');",
    'export default function noisy(x) {',
    "  console.log('called', x);",
    "  process.stdout.write('partial line without newline');",
    "  writeSync(1, 'raw fd write no newline');",
    '  return x * 2;',
    '}',
  ].join('\n'));
  const cases = await runCases(target, [input('a', '#default', [2]), input('b', '#default', [5])]);
  assert.deepEqual(cases.map((c) => c.outcome), [
    { kind: 'return', value: 4, argsAfter: [2] },
    { kind: 'return', value: 10, argsAfter: [5] },
  ]);
});

test('file targets ignore the subpath and look up the export name', async () => {
  const target = fileTarget('sub-replacement.mjs', 'export default function get(o, p) { return o[p]; }\nexport const n = 7;');
  const cases = await runCases(target, [input('a', '/sub#default', [{ k: 'v' }, 'k']), input('b', '#n', [])]);
  assert.deepEqual(cases.map((c) => c.outcome), [
    { kind: 'return', value: 'v', argsAfter: [{ k: 'v' }, 'k'] },
    { kind: 'return', value: 7, argsAfter: [] },
  ]);
});

test('argsAfter records mutation of arguments', async () => {
  const target = fileTarget('mutate.mjs', 'export function push(arr, v) { arr.push(v); return arr.length; }');
  const [c] = await runCases(target, [input('a', '#push', [[1], 2])]);
  assert.deepEqual(c!.outcome, { kind: 'return', value: 2, argsAfter: [[1, 2], 2] });
});

test('async results are tagged so they never equal synchronous ones', async () => {
  const target = fileTarget('async.mjs', [
    'export async function ok(x) { return x + 1; }',
    "export async function bad() { throw new RangeError('nope'); }",
    'export function sync(x) { return x + 1; }',
  ].join('\n'));
  const cases = await runCases(target, [input('a', '#ok', [1]), input('b', '#bad', []), input('c', '#sync', [1])]);
  assert.deepEqual(cases.map((c) => c.outcome), [
    { kind: 'return', value: { $async: 'fulfilled', value: 2 }, argsAfter: [1] },
    { kind: 'return', value: { $async: 'rejected', reason: { $err: 'RangeError', message: 'nope' } }, argsAfter: [] },
    { kind: 'return', value: 2, argsAfter: [1] },
  ]);
});

test('non-function exports are captured as constants; #* is the whole namespace', async () => {
  const target = fileTarget('consts.mjs', "export const version = '1.2.3';\nexport function f() {}");
  const cases = await runCases(target, [input('v', '#version', []), input('all', '#*', [])]);
  assert.deepEqual(cases[0]!.outcome, { kind: 'return', value: '1.2.3', argsAfter: [] });
  assert.deepEqual(cases[1]!.outcome, { kind: 'return', value: { f: { $fn: 'f' }, version: '1.2.3' }, argsAfter: [] });
});

test('CJS named exports resolve through module.exports', async () => {
  const target = fileTarget('named.cjs', 'exports.twice = function (x) { return this === exports ? x * 2 : -1; };');
  const [c] = await runCases(target, [input('a', '#twice', [4])]);
  assert.deepEqual(c!.outcome, { kind: 'return', value: 8, argsAfter: [4] });
});

test('opaque values, emitters, streams and timers are unsupported', async () => {
  const target = fileTarget('special.mjs', [
    "import { EventEmitter } from 'node:events';",
    "import { Readable } from 'node:stream';",
    'export const weak = () => ({ cache: new WeakMap() });',
    'export const emitter = () => new EventEmitter();',
    "export const stream = () => Readable.from(['a']);",
    'export const timer = () => { const t = setTimeout(() => {}, 100000); t.unref(); return t; };',
    'export const nested = (o) => { o.ee = new EventEmitter(); return 1; };',
  ].join('\n'));
  const cases = await runCases(target, [
    input('w', '#weak', []), input('e', '#emitter', []), input('s', '#stream', []),
    input('t', '#timer', []), input('n', '#nested', [{}]),
  ]);
  const reasons = cases.map((c) => (c.outcome.kind === 'unsupported' ? c.outcome.reason : `<${c.outcome.kind}>`));
  assert.equal(reasons[0], 'opaque value WeakMap');
  assert.match(reasons[1]!, /EventEmitter/);
  assert.match(reasons[2]!, /stream/);
  assert.match(reasons[3]!, /timer/);
  assert.match(reasons[4]!, /EventEmitter/);
});

test('process.exit inside a case marks it unsupported and the rest still run', async () => {
  const target = fileTarget('exits.mjs', 'export function bye() { process.exit(3); }\nexport function hi() { return "hi"; }');
  const cases = await runCases(target, [input('a', '#hi', []), input('b', '#bye', []), input('c', '#hi', [])]);
  assert.deepEqual(cases[0]!.outcome, { kind: 'return', value: 'hi', argsAfter: [] });
  assert.equal(cases[1]!.outcome.kind, 'unsupported');
  assert.match((cases[1]!.outcome as { reason: string }).reason, /exit/);
  assert.deepEqual(cases[2]!.outcome, { kind: 'return', value: 'hi', argsAfter: [] });
});

test('a module that throws while loading makes its cases unsupported', async () => {
  const target = fileTarget('broken.mjs', "throw new Error('boom at load');");
  const [c] = await runCases(target, [input('a', '#default', [])]);
  assert.deepEqual(c!.outcome, { kind: 'unsupported', reason: 'cannot load module: boom at load' });
});

test('a module that hangs while loading times out instead of hanging record', async () => {
  const target = fileTarget('hangs-on-load.mjs', 'while (true) {}\nexport default 1;');
  const cases = await runCases(target, [input('a', '#default', []), input('b', '#default', [])], {
    caseTimeoutMs: 200, loadTimeoutMs: 1500,
  });
  for (const c of cases) {
    assert.equal(c.outcome.kind, 'unsupported');
    assert.match((c.outcome as { reason: string }).reason, /timeout/);
  }
});

test('thrown non-errors are recorded deterministically', async () => {
  const target = fileTarget('throws-string.mjs', "export function f() { throw 'plain'; }");
  const [c] = await runCases(target, [input('a', '#f', [])]);
  assert.deepEqual(c!.outcome, { kind: 'throw', name: 'NonError', message: '"plain"' });
});

test('a hang in the second execution is still a timeout', async () => {
  const target = fileTarget('second-hangs.mjs', 'let calls = 0;\nexport function f() { if (calls++ > 0) while (true) {} return 1; }');
  const [c] = await runCases(target, [input('a', '#f', [])], { caseTimeoutMs: 200 });
  assert.equal(c!.outcome.kind, 'unsupported');
  assert.match((c!.outcome as { reason: string }).reason, /timeout/);
});

test('a large batch with many hangs keeps case order and finishes quickly', async () => {
  const target = fileTarget('mixed.mjs', 'export function f(n) { if (n % 5 === 0) while (true) {} return n * 2; }');
  const cases = Array.from({ length: 80 }, (_, n) => input(`c${n}`, '#f', [n]));
  const started = Date.now();
  const results = await runCases(target, cases, { caseTimeoutMs: 200 });
  const elapsed = Date.now() - started;
  assert.deepEqual(results.map((c) => c.id), cases.map((c) => c.id));
  results.forEach((c, n) => {
    if (n % 5 === 0) assert.equal(c.outcome.kind, 'unsupported', c.id);
    else assert.deepEqual(c.outcome, { kind: 'return', value: n * 2, argsAfter: [n] });
  });
  // 16 hangs at ~1s each (budget + respawn) would take ~16s serially.
  assert.ok(elapsed < 60_000, `took ${elapsed}ms`);
});

// --- R24: transpiled CommonJS defaults ------------------------------------------------------------

test('a transpiled-CJS default export (__esModule + exports.default) is called with the args', async () => {
  const target = scratchPackage('esmodule-cjs', ESMODULE_CJS);
  const cases = await runCases(target, [input('a', '#default', [21]), input('b', '#label', [])]);
  assert.deepEqual(cases.map((c) => c.outcome), [
    { kind: 'return', value: 42, argsAfter: [21] },
    { kind: 'return', value: 'L', argsAfter: [] },
  ]);
  assert.deepEqual(await probeExports(target, ['#default', '#label']), { '#default': 'function', '#label': 'value' });
});

test('calling a non-callable export with arguments is unsupported', async () => {
  const target = fileTarget('not-callable.mjs', 'export const n = 7;');
  const cases = await runCases(target, [input('a', '#n', [1]), input('b', '#n', [])]);
  assert.deepEqual(cases.map((c) => c.outcome), [
    { kind: 'unsupported', reason: 'export is not callable' },
    { kind: 'return', value: 7, argsAfter: [] },
  ]);
});

// --- R25: function-valued evidence ---------------------------------------------------------------

test('functions in results or arguments are not evidence; namespace snapshots still are', async () => {
  const target = fileTarget('fn-valued.mjs', [
    'export function adder(n) { return (x) => x + n; }',
    'export function factory() { return { run() {} }; }',
    'export function attach(o) { o.cb = () => 1; return 1; }',
    'export function apply(fn, x) { return fn(x); }',
    'export const api = { go() {} };',
  ].join('\n'));
  const cases = await runCases(target, [
    input('a', '#adder', [1]),
    input('b', '#factory', []),
    input('c', '#attach', [{}]),
    input('d', '#apply', [{ $fn: 'cb' }, 2]),
    input('e', '#*', []),
    input('f', '#api', []),
  ]);
  const outcomes = cases.map((c) => c.outcome);
  assert.deepEqual(outcomes[0], { kind: 'unsupported', reason: 'returns a function' });
  assert.deepEqual(outcomes[1], { kind: 'unsupported', reason: 'returns a function' });
  assert.deepEqual(outcomes[2], { kind: 'unsupported', reason: 'returns a function' });
  assert.deepEqual(outcomes[3], { kind: 'unsupported', reason: 'takes a function argument' });
  assert.equal(outcomes[4]!.kind, 'return', 'the #* namespace snapshot is kept');
  assert.deepEqual(outcomes[5], { kind: 'return', value: { go: { $fn: 'go' } }, argsAfter: [] }, 'zero-arg constant capture is kept');
});

test('a function nested under a user $-key is still found', async () => {
  const target = fileTarget('fn-escaped.mjs', 'export function f() { return { $weird: { inner: () => 1 } }; }');
  const [c] = await runCases(target, [input('a', '#f', [])]);
  assert.deepEqual(c!.outcome, { kind: 'unsupported', reason: 'returns a function' });
});

// --- R26: missing exports ------------------------------------------------------------------------

test('an export that is missing or undefined is unsupported for any argument count', async () => {
  const target = fileTarget('missing.mjs', 'export const u = undefined;\nexport function f() { return 1; }');
  const cases = await runCases(target, [
    input('a', '#missing', []),
    input('b', '#missing', [1]),
    input('c', '#u', []),
    input('d', '#u', ['x', 2]),
  ]);
  for (const c of cases) assert.deepEqual(c.outcome, { kind: 'unsupported', reason: 'export not found' }, c.id);
});

test('an undefined default export is unsupported, a package without default is still the namespace', async () => {
  const undefinedDefault = fileTarget('undefined-default.mjs', 'export default undefined;');
  const [ns] = await runCases(pkg('esm-only-lite'), [input('a', '#default', [])]);
  assert.equal(ns!.outcome.kind, 'return');
  assert.deepEqual(Object.keys((ns!.outcome as { value: Record<string, Encoded> }).value).sort(), ['hang', 'never', 'rand', 'slug']);
  const cases = await runCases(undefinedDefault, [input('a', '#default', []), input('b', '#default', [1])]);
  for (const c of cases) assert.deepEqual(c.outcome, { kind: 'unsupported', reason: 'export not found' }, c.id);
});

test('members of a transpiled-CJS default object are found, with the object as this', async () => {
  const target = scratchPackage('esmodule-object', [
    "'use strict';",
    "Object.defineProperty(exports, '__esModule', { value: true });",
    'const api = { k: 3, times(x) { return this === api ? x * this.k : -1; } };',
    'exports.default = api;',
  ].join('\n'));
  const cases = await runCases(target, [input('a', '#times', [2]), input('b', '#k', []), input('c', '#nope', [])]);
  assert.deepEqual(cases.map((c) => c.outcome), [
    { kind: 'return', value: 6, argsAfter: [2] },
    { kind: 'return', value: 3, argsAfter: [] },
    { kind: 'unsupported', reason: 'export not found' },
  ]);
});

// --- R28: strict lookup for replacement files ------------------------------------------------------

test('file targets: #default is exactly the default export, #name exactly the named export', async () => {
  const noDefault = fileTarget('strict-no-default.mjs', 'export const a = 1;\nexport const b = "x";');
  const esmodule = fileTarget('strict-esmodule.cjs', ESMODULE_CJS);
  const object = fileTarget('strict-object.cjs', [
    "Object.defineProperty(exports, '__esModule', { value: true });",
    'exports.default = { pad(s) { return s; } };',
  ].join('\n'));
  const plain = fileTarget('strict-plain.cjs', 'module.exports = function twice(x) { return x * 2; };\nmodule.exports.k = 3;');
  const notFound = { kind: 'unsupported', reason: 'export not found' };
  const [nd] = await runCases(noDefault, [input('a', '#default', [])]);
  assert.deepEqual(nd!.outcome, notFound, 'no namespace fallback');
  const es = await runCases(esmodule, [input('a', '#default', [21]), input('b', '#label', [])]);
  assert.deepEqual(es.map((c) => c.outcome), [
    { kind: 'unsupported', reason: 'export is not callable' }, // import() yields module.exports, not exports.default
    { kind: 'return', value: 'L', argsAfter: [] },
  ]);
  const [ob] = await runCases(object, [input('a', '#pad', ['x'])]);
  assert.deepEqual(ob!.outcome, notFound, 'no exports.default member fallback');
  const pl = await runCases(plain, [input('a', '#default', [4]), input('b', '#k', [])]);
  assert.deepEqual(pl.map((c) => c.outcome), [
    { kind: 'return', value: 8, argsAfter: [4] },
    { kind: 'return', value: 3, argsAfter: [] },
  ]);
  assert.deepEqual(await probeExports(esmodule, ['#default', '#label', '#nope']), { '#default': 'value', '#label': 'value', '#nope': 'value' });
});

test('empty case list spawns nothing', async () => {
  assert.deepEqual(await runCases(pkg('pad-left-lite'), []), []);
});

// --- probeExports ------------------------------------------------------------------------------

test('probeExports reports function, value and unloadable exports', async () => {
  const kinds = await probeExports(pkg('esm-only-lite'), ['#slug', '/sub#default', '#*', '#missing', '/nope#default']);
  assert.deepEqual(kinds, {
    '#slug': 'function', '/sub#default': 'function', '#*': 'value', '#missing': 'value', '/nope#default': 'unloadable',
  });
});
