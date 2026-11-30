import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectInputs } from '../src/inputs.js';
import { CORPUS, fnv1a, mulberry32 } from '../src/inputs/generate.js';
import { detectProject } from '../src/project.js';
import { DepkillError, type CaseInput, type ProjectInfo, type TsModule } from '../src/types.js';
import { scanUsage } from '../src/usage.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const typescript = createRequire(import.meta.url)('typescript') as TsModule;
let root: string;
let withTs: ProjectInfo;
let noTs: ProjectInfo;

function write(rel: string, text: string): void {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-')));
  cpSync(fixture, root, { recursive: true });
  write('src/calls.ts', [
    "import { slug as s } from 'esm-only-lite';",
    "import get from 'esm-only-lite/sub';",
    "import * as ns from 'esm-only-lite';",
    "const pad = require('pad-left-lite');",
    "s('A');",
    's(`B`);',
    "s('A');",
    's(-1);',
    "s(('paren' as string));",
    's(someVariable);',
    's(...spread);',
    "s(`t${'x'}`);",
    "get({ a: [1, true, null, undefined], 'b-c': -2.5 }, 'a.0');",
    "get({ __proto__: null }, 'x');",
    "get({ [k]: 1 }, 'x');",
    "ns.slug('Via Namespace');",
    "pad('7', 2);",
    "require('pad-left-lite')('z', 2, '-');",
  ].join('\n'));
  write('src/typed.ts', "import { f, g, h, r, version } from 'typed-lite';\nexport { f, g, h, r, version };\n");
  write('src/default-object.ts', "import lib from 'is-odd-lite';\nlib.helper('h', 1);\nlib(3);\n");
  write('node_modules/typed-lite/package.json', JSON.stringify({ name: 'typed-lite', version: '1.0.0', main: 'index.js', types: 'index.d.ts' }));
  write('node_modules/typed-lite/index.js', 'exports.f = () => 1; exports.g = () => 2; exports.h = () => 3; exports.version = "1";');
  write('node_modules/typed-lite/index.d.ts', [
    "export declare function f(mode: 'a' | 'b', flag?: boolean): string;",
    'export declare function g(xs: readonly number[]): number;',
    'export declare function h(o: object): void;',
    'export declare function r(...xs: string[]): void;',
    'export declare const version: string;',
  ].join('\n'));
  withTs = { ...detectProject(root), ts: typescript };
  noTs = { ...withTs, ts: null };
});

after(() => rmSync(root, { recursive: true, force: true }));

const bySource = (cases: CaseInput[], source: string): CaseInput[] => cases.filter((c) => c.source === source);
const argsOf = (cases: CaseInput[], exportId: string): unknown[] => cases.filter((c) => c.exportId === exportId).map((c) => c.args);

function sitesFor(project: ProjectInfo, pkg: string) {
  return scanUsage(project, new Set([pkg]));
}

// --- callsite ----------------------------------------------------------------------------------

test('callsite inputs: literal arguments of calls to bindings imported from the package', () => {
  const cases = collectInputs(withTs, 'esm-only-lite', sitesFor(withTs, 'esm-only-lite'), { maxGenerated: 0 });
  const callsite = bySource(cases, 'callsite');
  // src/calls.ts sorts before src/esm.mjs
  assert.deepEqual(argsOf(callsite, '#slug'), [['A'], ['B'], [-1], ['paren'], ['Via Namespace'], ['Hello World']]);
  assert.deepEqual(argsOf(callsite, '/sub#default'), [[{ a: [1, true, null, { $u: 1 }], 'b-c': -2.5 }, 'a.0']]);
  assert.ok(callsite.every((c, i, all) => all.findIndex((o) => o.id === c.id) === i), 'ids are unique');
  assert.match(callsite[0]!.id, /^callsite-#slug-\d+$/);
});

test('callsite inputs: require bindings and inline require calls', () => {
  const cases = collectInputs(withTs, 'pad-left-lite', sitesFor(withTs, 'pad-left-lite'), { maxGenerated: 0 });
  // src/calls.ts sorts before src/index.js
  assert.deepEqual(argsOf(bySource(cases, 'callsite'), '#default'), [['7', 2], ['z', 2, '-'], ['5', 3, '0']]);
});

test('callsite inputs: members of a default-import binding are their own export ids', () => {
  const cases = collectInputs(withTs, 'is-odd-lite', sitesFor(withTs, 'is-odd-lite'), { maxGenerated: 0 });
  const callsite = bySource(cases, 'callsite');
  assert.deepEqual(argsOf(callsite, '#helper'), [['h', 1]]);
  // src/default-object.ts sorts before src/esm.mjs
  assert.deepEqual(argsOf(callsite, '#default'), [[3]]);
});

test('without TypeScript there are no callsite or generated inputs', () => {
  const cases = collectInputs(noTs, 'pad-left-lite', sitesFor(noTs, 'pad-left-lite'), { maxGenerated: 50 });
  assert.deepEqual(cases, []);
});

// --- generated ---------------------------------------------------------------------------------

test('generated inputs follow the types entry, capped and deterministic', () => {
  const sites = sitesFor(withTs, 'pad-left-lite');
  const a = bySource(collectInputs(withTs, 'pad-left-lite', sites, { maxGenerated: 50 }), 'generated');
  const b = bySource(collectInputs(withTs, 'pad-left-lite', sites, { maxGenerated: 50 }), 'generated');
  assert.equal(a.length, 50);
  assert.deepEqual(a, b);
  assert.ok(a.every((c) => c.exportId === '#default' && (c.args.length === 2 || c.args.length === 3)));
  assert.ok(a.every((c) => typeof c.args[0] === 'string'));
  assert.equal(new Set(a.map((c) => JSON.stringify(c.args))).size, 50, 'no duplicate argument lists');
  assert.match(a[0]!.id, /^generated-#default-\d+$/);
});

test('generated inputs enumerate literal unions, optional params and arrays', () => {
  const sites = sitesFor(withTs, 'typed-lite');
  assert.deepEqual(sites.flatMap((s) => s.exportIds), ['#f', '#g', '#h', '#r', '#version']);
  const cases = collectInputs(withTs, 'typed-lite', sites, { maxGenerated: 200 });
  const gen = bySource(cases, 'generated');
  assert.deepEqual(argsOf(gen, '#f'), [['a'], ['b'], ['a', true], ['a', false], ['b', true], ['b', false]]);
  assert.equal(argsOf(gen, '#g').length, 3);
  assert.deepEqual(argsOf(gen, '#g')[0], [[]]);
  assert.deepEqual(argsOf(gen, '#h'), [], 'object params are not generated');
  assert.deepEqual(argsOf(gen, '#r'), [], 'rest params are not generated');
  assert.deepEqual(argsOf(gen, '#version'), [[]], 'non-function export gets one constant capture');
});

test('exportKinds from a probe decide constant capture', () => {
  const sites = [{ file: 'x.ts', line: 1, specifier: 'esm-only-lite', pkg: 'esm-only-lite', exportIds: ['#*', '#rand', '/sub#default'] }];
  const cases = collectInputs(noTs, 'esm-only-lite', sites, {
    maxGenerated: 10, exportKinds: { '#*': 'value', '#rand': 'function', '/sub#default': 'function' },
  });
  assert.deepEqual(cases, [{ id: 'generated-#*-0', exportId: '#*', source: 'generated', args: [] }]);
});

test('corpus and PRNG helpers are stable', () => {
  assert.equal(fnv1a(''), 0x811c9dc5);
  assert.equal(fnv1a('a'), 0xe40c292c);
  const r1 = mulberry32(1);
  const r2 = mulberry32(1);
  assert.equal(r1(), r2());
  assert.equal(CORPUS.strings.length, 10);
  assert.equal(CORPUS.numbers.length, 10);
  assert.ok(Object.is(CORPUS.numbers[1], -0));
});

// --- agent -------------------------------------------------------------------------------------

test('agent inputs come from .depkill/<pkg>/inputs.mjs and are encoded', () => {
  write('.depkill/pad-left-lite/inputs.mjs', "export default { '#default': [['1', 4, 'x'], ['', -0], [undefined, NaN]] };");
  try {
    const cases = collectInputs(noTs, 'pad-left-lite', sitesFor(noTs, 'pad-left-lite'), { maxGenerated: 0 });
    assert.deepEqual(cases, [
      { id: 'agent-#default-0', exportId: '#default', source: 'agent', args: ['1', 4, 'x'] },
      { id: 'agent-#default-1', exportId: '#default', source: 'agent', args: ['', { $n: '-0' }] },
      { id: 'agent-#default-2', exportId: '#default', source: 'agent', args: [{ $u: 1 }, { $n: 'NaN' }] },
    ]);
  } finally {
    rmSync(join(root, '.depkill'), { recursive: true, force: true });
  }
});

test('malformed agent inputs are a usage error', () => {
  write('.depkill/pad-left-lite/inputs.mjs', "export default { '#default': 'not an array' };");
  try {
    assert.throws(
      () => collectInputs(noTs, 'pad-left-lite', sitesFor(noTs, 'pad-left-lite'), { maxGenerated: 0 }),
      (error: unknown) => error instanceof DepkillError && error.exitCode === 2 && /inputs\.mjs/.test(error.message),
    );
  } finally {
    rmSync(join(root, '.depkill'), { recursive: true, force: true });
  }
});

test('agent inputs file that fails to load is a usage error', () => {
  write('.depkill/pad-left-lite/inputs.mjs', "throw new Error('bad inputs');");
  try {
    assert.throws(
      () => collectInputs(noTs, 'pad-left-lite', sitesFor(noTs, 'pad-left-lite'), { maxGenerated: 0 }),
      (error: unknown) => error instanceof DepkillError && /bad inputs/.test(error.message),
    );
  } finally {
    rmSync(join(root, '.depkill'), { recursive: true, force: true });
  }
});
