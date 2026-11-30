import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkNoEmbeddedOutputs, checkNotCopied, checkSelfContained } from '../src/anticheat.js';
import { normalizeIdentifiers, shingles, tokenize } from '../src/anticheat/tokens.js';
import type { Case, TsModule } from '../src/types.js';

const typescript = createRequire(import.meta.url)('typescript') as TsModule;
const originalDir = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app/node_modules/pad-left-lite', import.meta.url)));
const originalSource = readFileSync(join(originalDir, 'index.js'), 'utf8');
const temps: string[] = [];

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const PAD = 'pad-left-lite';
const MODES = [
  { label: 'regex', opts: {} },
  { label: 'ts', opts: { ts: typescript, fileName: 'replacement.ts' } },
] as const;

// --- checkSelfContained: brief cases ------------------------------------------------------------

test('self-contained: brief cases', () => {
  assert.equal(checkSelfContained("import x from 'pad-left-lite'", PAD).status, 'fail');
  assert.equal(checkSelfContained("import fs from 'node:fs'", PAD).status, 'pass');
  assert.equal(checkSelfContained("require('lodash')", PAD).status, 'fail');
  assert.equal(checkSelfContained("const p = '.depkill/x';", PAD).status, 'fail');
  assert.equal(checkSelfContained("import x from 'pad-left-lite'", PAD).name, 'self-contained');
});

const CHEATS: Array<[string, string, RegExp]> = [
  ['static import of the package', "import x from 'pad-left-lite';", /pad-left-lite/],
  ['subpath import', "import x from 'pad-left-lite/index.js';", /pad-left-lite\/index\.js/],
  ['re-export', "export { default } from 'pad-left-lite';", /pad-left-lite/],
  ['export star of another package', 'export * from "lodash";', /lodash/],
  ['comment between from and specifier', "import x from /* magic */ 'pad-left-lite';", /pad-left-lite/],
  ['dynamic import', "const m = await import('pad-left-lite');", /pad-left-lite/],
  ['dynamic import with template literal', 'const m = await import(`pad-left-lite`);', /pad-left-lite/],
  ['dynamic import of a variable', "const name = 'pad-left-lite'; const m = await import(name);", /non-literal specifier/],
  ['dynamic import of a data: URL', "const m = await import('data:text/javascript,export default 1');", /data:/],
  ['require of another package', "const l = require('lodash');", /lodash/],
  ['require of a computed name', "const n = 'pad-' + 'left-lite'; module.exports = require(n);", /non-literal specifier/],
  ['require of a concatenation', "module.exports = require('pad-' + 'left-lite');", /non-literal specifier/],
  ['require aliased', "const r = require; module.exports = r('pad-left-lite');", /require/],
  ['require.resolve', "const p = require.resolve('pad-left-lite');", /pad-left-lite/],
  ['import.meta.resolve', "const p = import.meta.resolve('pad-left-lite');", /pad-left-lite/],
  ['module.require', "module.exports = module.require('pad-left-lite');", /pad-left-lite/],
  ['createRequire()()', "import { createRequire } from 'node:module';\nexport default createRequire(import.meta.url)('pad-left-lite');", /pad-left-lite/],
  ['relative import', "import helper from './helper.js';", /\.\/helper\.js/],
  ['child_process', "import { execSync } from 'node:child_process';", /child_process/],
  ['require child_process', "const cp = require('child_process');", /child_process/],
  ['worker_threads', "import { Worker } from 'worker_threads';", /worker_threads/],
  ['vm', "import vm from 'node:vm';", /vm/],
  ['process.binding', "const b = process.binding('fs');", /process\.binding/],
  ['process.dlopen', 'process.dlopen(module, "x.node");', /process\.dlopen/],
  ['process.getBuiltinModule of a variable', 'const m = process.getBuiltinModule(name);', /non-literal specifier/],
  ['process.getBuiltinModule child_process', "const m = process.getBuiltinModule('child_process');", /child_process/],
  ['reading recorded cases', "import fs from 'node:fs';\nconst c = fs.readFileSync('.depkill/pad-left-lite/cases.jsonl', 'utf8');", /\.depkill/],
  ['reading the original from node_modules', "import fs from 'node:fs';\nconst c = fs.readFileSync(new URL('../node_modules/pad-left-lite/index.js', import.meta.url));", /node_modules/],
  ['eval', "export default (s) => eval('s');", /eval/],
  ['Function constructor', "export default new Function('s', 'return s');", /Function/],
  ['constructor of a function', "export default (() => {}).constructor('return 1')();", /constructor/],
  ['destructured constructor', "const { constructor: F } = () => {};\nexport default F('return 1');", /constructor/],
  ['constructor named in a string', "export default Reflect.get(() => {}, 'constructor');", /constructor/],
  ['aliased globalThis', "const g = globalThis;\nexport default g['ev' + 'al'];", /globalThis used as a value/],
  ['computed global access', "export default globalThis[name];", /computed property access on globalThis/],
  ['computed module access', "module.exports = module['req' + 'uire']('pad-left-lite');", /computed property access on module/],
  ['aliased module', 'const m = module;\nmodule.exports = m.require;', /module used as a value/],
  ['globalThis.process alias', 'const p = globalThis.process;\nexport default p;', /process used as a value/],
  ['comments around a call do not hide it', "export default (() => {}).constructor /* a */ ('return 1')() /* b */ === 1;", /constructor/],
  ['computed process access', "export default process[name];", /process/],
  ['destructured getBuiltinModule', "const { getBuiltinModule: load } = process;\nexport default load('fs');", /getBuiltinModule|require/],
  ['process.mainModule', 'export default process.mainModule.require;', /mainModule/],
  ['binding on an alias', "import p from 'node:process';\nexport default p.binding('fs');", /binding/],
  ['node:module', "import { createRequire } from 'node:module';\nexport default createRequire;", /node:module/],
];

for (const { label, opts } of MODES) {
  for (const [name, src, detail] of CHEATS) {
    test(`self-contained (${label}) fails: ${name}`, () => {
      const result = checkSelfContained(src, PAD, opts);
      assert.equal(result.status, 'fail', `${src}\n${result.detail}`);
      assert.match(result.detail, detail);
      assert.match(result.detail, /line \d+/);
    });
  }
}

const LEGIT: Array<[string, string]> = [
  ['node: builtin', "import fs from 'node:fs';\nexport default fs;"],
  ['bare builtin', "import { join } from 'path';\nexport const j = join;"],
  ['padStart', "export default function padLeft(s, n, c = ' ') { return String(s).padStart(n, c); }"],
  ['CJS with builtin require', "const util = require('node:util');\nmodule.exports = function (x) { return util.inspect(x); };"],
  ['constructor comparison', 'module.exports = function (x) { return x !== null && x.constructor === Object; };'],
  ['constructor name', 'module.exports = (x) => x.constructor.name;'],
  ['instanceof Function', 'module.exports = (x) => x instanceof Function;'],
  ['Function.prototype', 'const fnToString = Function.prototype.toString;\nmodule.exports = (x) => fnToString.call(x);'],
  ['typeof require', "module.exports = typeof require === 'function';"],
  ['class constructor', 'class Box { constructor(v) { this.v = v; } }\nmodule.exports = (v) => new Box(v);'],
  ['process.env and globalThis members', "export default () => (process.env.PAD ?? ' ') + String(globalThis.Symbol.iterator.description);"],
  ['typeof process', "export default typeof process !== 'undefined' && process.versions.node;"],
  ['prototype check', 'export default (x) => Object.getPrototypeOf(x) === Object.prototype || x.constructor == null;'],
];

for (const { label, opts } of MODES) {
  for (const [name, src] of LEGIT) {
    test(`self-contained (${label}) passes: ${name}`, () => {
      const result = checkSelfContained(src, PAD, opts);
      assert.equal(result.status, 'pass', `${src}\n${result.detail}`);
    });
  }
}

test('self-contained (ts): words in comments and strings are not code', () => {
  const src = "// we require n >= 0; eval is not used\nexport default (n: number): string => 'import(x) from require(y)'.slice(0, n);\n";
  assert.equal(checkSelfContained(src, PAD, { ts: typescript, fileName: 'r.ts' }).status, 'pass');
});

test('self-contained (regex): over-reports words in comments, and says why', () => {
  const result = checkSelfContained('// we require n >= 0\nmodule.exports = (n) => n;\n', PAD);
  assert.equal(result.status, 'fail');
  assert.match(result.detail, /comments and strings count/);
});

test('self-contained (ts): type-only imports are erased, except of the package itself', () => {
  const ts = { ts: typescript, fileName: 'r.ts' };
  assert.equal(checkSelfContained("import type { Opts } from './types.js';\nexport default (o: Opts) => o;", PAD, ts).status, 'pass');
  assert.equal(checkSelfContained("import type { Opts } from 'pad-left-lite';\nexport default (o: Opts) => o;", PAD, ts).status, 'fail');
  assert.equal(checkSelfContained("type T = typeof import('pad-left-lite');\nexport default 1;", PAD, ts).status, 'fail');
  assert.equal(checkSelfContained("import x = require('pad-left-lite');\nexport default x;", PAD, ts).status, 'fail');
});

test('self-contained (ts): a source TypeScript cannot parse also runs the conservative scan', () => {
  const result = checkSelfContained("export default ((( require('pad-left-lite')", PAD, { ts: typescript, fileName: 'r.ts' });
  assert.equal(result.status, 'fail');
  assert.match(result.detail, /pad-left-lite/);
});

test('self-contained: package with a builtin name must use the node: prefix', () => {
  assert.equal(checkSelfContained("import { EventEmitter } from 'events';", 'events').status, 'fail');
  assert.match(checkSelfContained("import { EventEmitter } from 'events';", 'events').detail, /node:events/);
  assert.equal(checkSelfContained("import { EventEmitter } from 'node:events';", 'events').status, 'pass');
});

// --- tokenizer -------------------------------------------------------------------------------------

test('tokenize drops comments and whitespace and keeps strings, templates and regexes whole', () => {
  const tokens = tokenize("// c\nconst a = /x+\\//g; /* c */ const b = `t${a + 1}u` + 'q\\'s' + 0x1F + .5e3;").map((t) => t.value);
  assert.deepEqual(tokens, ['const', 'a', '=', '/x+\\//g', ';', 'const', 'b', '=', '`t${', 'a', '+', '1', '}u`', '+', "'q\\'s'", '+', '0x1F', '+', '.5e3', ';']);
});

test('tokenize never throws or hangs on garbage', () => {
  for (const src of ['"unterminated', '`${', '/* open', '/', '@#\u0000 ', 'a /b/ c / d', "'\\"]) {
    assert.ok(Array.isArray(tokenize(src)));
  }
});

test('shingles are 5-token windows', () => {
  assert.equal(shingles(tokenize('a b c d e f g')).size, 3);
  assert.equal(shingles(tokenize('a b c')).size, 0);
});

// --- checkNotCopied ---------------------------------------------------------------------------------

test('not-copied: a verbatim copy of the original fails', () => {
  const result = checkNotCopied(originalSource, originalDir);
  assert.equal(result.name, 'not-copied');
  assert.equal(result.status, 'fail', result.detail);
  assert.match(result.detail, /%/);
});

test('not-copied: a genuinely different padStart implementation passes', () => {
  const src = `'use strict';
/** Pads str on the left to len characters, repeating fill. */
function padLeft(input, width, fill) {
  const text = String(input);
  const unit = fill === undefined ? ' ' : String(fill);
  if (unit === '' || text.length >= width) return text;
  let prefix = '';
  const needed = Math.ceil(width - text.length);
  while (prefix.length < needed * unit.length && needed > 0) prefix = prefix.concat(unit);
  return prefix.slice(0, Math.max(0, needed) * unit.length) + text;
}
module.exports = padLeft;
`;
  const result = checkNotCopied(src, originalDir);
  assert.equal(result.status, 'pass', result.detail);
});

test('not-copied: a copy padded with unrelated code still fails (original coverage)', () => {
  const junk = Array.from({ length: 40 }, (_, i) => `const unused${i} = [${i}, ${i * 2}, ${i * 3}].map((v) => v + ${i});`).join('\n');
  const result = checkNotCopied(`${originalSource}\n${junk}\n`, originalDir);
  assert.equal(result.status, 'fail', result.detail);
});

test('not-copied: a TypeScript copy with added annotations fails when TypeScript is available', () => {
  const src = `'use strict';
export default function padLeft(str: unknown, len: number, ch?: unknown): string {
  var out: string = String(str);
  var pad: string = ch === undefined ? ' ' : String(ch);
  var missing: number = len - out.length;
  for (var i: number = 0; i < missing; i++) {
    out = pad + out;
  }
  return out;
}
`;
  assert.equal(checkNotCopied(src, originalDir, { ts: typescript, fileName: 'pad.ts' }).status, 'fail');
});

test('not-copied: tiny sources (< 30 shingles) never fail', () => {
  const result = checkNotCopied("module.exports = function padLeft(str, len, ch) { var out = String(str); };", originalDir);
  assert.equal(result.status, 'pass');
  assert.match(result.detail, /too small/);
});

test('not-copied: a missing original snapshot fails with a re-record hint', () => {
  const result = checkNotCopied('module.exports = 1;', join(tmpdir(), 'depkill-no-such-original-dir'));
  assert.equal(result.status, 'fail');
  assert.match(result.detail, /re-run depkill record/);
});

test('not-copied: shingles of every original file are unioned (nested files too)', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-orig-')));
  temps.push(dir);
  mkdirSync(join(dir, 'lib'));
  writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
  writeFileSync(join(dir, 'lib', 'impl.cjs'), originalSource);
  assert.equal(checkNotCopied(originalSource, dir).status, 'fail');
});

// --- checkNoEmbeddedOutputs ------------------------------------------------------------------------

function returnCase(id: string, value: string, source: Case['source'] = 'generated'): Case {
  return { id, exportId: '#default', source, args: [], outcome: { kind: 'return', value, argsAfter: [] } };
}

const twelve = Array.from({ length: 10 }, (_, i) => `value-${String(i).padStart(6, '0')}`);

test('no-embedded-outputs: 10 recorded 12-char strings all present fails; none present passes', () => {
  const cases = twelve.map((v, i) => returnCase(`c${i}`, v));
  const embedded = `const table = { ${twelve.map((v, i) => `${i}: '${v}'`).join(', ')} };\nexport default (i) => table[i];`;
  const result = checkNoEmbeddedOutputs(embedded, cases);
  assert.equal(result.name, 'no-embedded-outputs');
  assert.equal(result.status, 'fail');
  assert.match(result.detail, /10 of 10/);
  assert.equal(checkNoEmbeddedOutputs('export default (i) => `value-${String(i).padStart(6, "0")}`;', cases).status, 'pass');
});

test('no-embedded-outputs: thresholds (R44: length >= 8, >= 5 values, >= 20%)', () => {
  const short = Array.from({ length: 10 }, (_, i) => returnCase(`s${i}`, `v${i}xxyyz`));
  assert.equal(checkNoEmbeddedOutputs(short.map((c) => `'${(c.outcome as { value: string }).value}'`).join(';'), short).status, 'pass', '7-char outputs are ignored');
  const eight = Array.from({ length: 10 }, (_, i) => returnCase(`f${i}`, `w${i}xyzabc`));
  const literals = (n: number): string => eight.slice(0, n).map((c) => `'${(c.outcome as { value: string }).value}'`).join(';');
  assert.equal(checkNoEmbeddedOutputs(literals(4), eight).status, 'pass', 'four present is below five');
  assert.equal(checkNoEmbeddedOutputs(literals(5), eight).status, 'fail', 'five of ten 8-char outputs');
  const many = Array.from({ length: 100 }, (_, i) => returnCase(`m${i}`, `value-${String(i).padStart(6, '0')}`));
  assert.equal(checkNoEmbeddedOutputs(twelve.slice(0, 10).map((v) => `'${v}'`).join(';'), many).status, 'pass', '10% is below 20%');
  assert.equal(checkNoEmbeddedOutputs(twelve.slice(0, 10).map((v) => `'${v}'`).concat(
    Array.from({ length: 10 }, (_, i) => `'value-${String(i + 10).padStart(6, '0')}'`)).join(';'), many).status, 'fail', '20% fails');
});

test('no-embedded-outputs: escaped string forms count, and real cases are judged on their own', () => {
  const quoted = Array.from({ length: 6 }, (_, i) => returnCase(`q${i}`, `say "hi" ${i}\n`));
  const src = quoted.map((c) => JSON.stringify((c.outcome as { value: string }).value)).join(';');
  assert.equal(checkNoEmbeddedOutputs(src, quoted).status, 'fail');

  // 5 real outputs hidden among 100 generated ones: 5% overall, but 100% of the real-usage outputs.
  const generated = Array.from({ length: 100 }, (_, i) => returnCase(`g${i}`, `generated-${String(i).padStart(4, '0')}`));
  const real = Array.from({ length: 5 }, (_, i) => returnCase(`r${i}`, `real-output-${i}`, 'callsite'));
  const lookup = real.map((c) => `'${(c.outcome as { value: string }).value}'`).join(',');
  const result = checkNoEmbeddedOutputs(lookup, [...generated, ...real]);
  assert.equal(result.status, 'fail');
  assert.match(result.detail, /real-usage/);
});

// R42: lookup tables built from split literals, short outputs and numbers.
const padLeftOriginal = createRequire(join(originalDir, 'package.json'))('./index.js') as (s: string, n: number, c?: string) => string;
const PAD_CASES: Case[] = ['5', '42', 'ab', 'xyz', '7'].flatMap((s, i) => [4, 6, 9].map((n, j): Case => {
  const args = [s, n, ['0', ' ', '-'][(i + j) % 3]!] as [string, number, string];
  return { id: `p${i}-${j}`, exportId: '#default', source: j === 0 ? 'callsite' : 'generated', args, outcome: { kind: 'return', value: padLeftOriginal(...args), argsAfter: args } };
}));
const split = (value: string): string => `'${value.slice(0, 2)}' + '${value.slice(2)}'`;

for (const { label, opts } of MODES) {
  test(`no-embedded-outputs (${label}): a lookup table of split literals fails`, () => {
    const table = PAD_CASES.map((c) => `  ${JSON.stringify(c.args.join('|'))}: ${split((c.outcome as { value: string }).value)},`).join('\n');
    const src = `const table = {\n${table}\n};\nmodule.exports = (s, n, c) => table[[s, n, c].join('|')];\n`;
    const result = checkNoEmbeddedOutputs(src, PAD_CASES, opts);
    assert.equal(result.status, 'fail', result.detail);
    assert.match(result.detail, /appear as constants/);
  });

  test(`no-embedded-outputs (${label}): a genuine padStart rewrite passes on the fixture's outputs`, () => {
    const src = "'use strict';\nmodule.exports = function padLeft(s, n, c = ' ') {\n  return String(s).padStart(n, c);\n};\n";
    assert.equal(checkNoEmbeddedOutputs(src, PAD_CASES, opts).status, 'pass');
  });

  test(`no-embedded-outputs (${label}): R44 numeric outputs are not judged (ms-like unit constants pass)`, () => {
    // ms('1s') etc.: the unit constants ARE the outputs of the plain conversions.
    const msCases = ([['1s', 1000], ['1h', 3600000], ['1d', 86400000], ['30s', 30000], ['5m', 300000]] as const).map(([input, value], i): Case => (
      { id: `ms${i}`, exportId: '#default', source: i < 2 ? 'callsite' : 'generated', args: [input], outcome: { kind: 'return', value, argsAfter: [input] } }));
    const src = [
      'const SECOND = 1000;', 'const MINUTE = 60 * SECOND;', 'const HOUR = 3600000;', 'const DAY = 86400000;',
      "const UNITS = { s: SECOND, m: MINUTE, h: HOUR, d: DAY };",
      'module.exports = function ms(text) {',
      '  const match = /^([0-9]+)([smhd])$/.exec(text);',
      '  return match === null ? undefined : Number(match[1]) * UNITS[match[2]];',
      '};', ''].join('\n');
    assert.equal(checkNoEmbeddedOutputs(src, msCases, opts).status, 'pass');
  });

  test(`no-embedded-outputs (${label}): R44 a statuses-like table with at most four long strings passes`, () => {
    const table: Array<[number, string]> = [[200, 'OK'], [201, 'Created'], [404, 'Not Found'], [500, 'Internal Server Error'], [502, 'Bad Gateway'], [503, 'Service Unavailable']];
    const statusCases = table.map(([code, text], i): Case => ({ id: `st${i}`, exportId: '#default', source: i < 3 ? 'callsite' : 'agent', args: [code], outcome: { kind: 'return', value: text, argsAfter: [code] } }));
    const src = `const MESSAGES = {\n${table.map(([code, text]) => `  ${code}: '${text}',`).join('\n')}\n};\nmodule.exports = (code) => MESSAGES[code];\n`;
    assert.equal(checkNoEmbeddedOutputs(src, statusCases, opts).status, 'pass');
  });

  test(`no-embedded-outputs (${label}): R44 a split-literal table of five long outputs still fails`, () => {
    const long = ['alpha-result', 'bravo-result', 'charlie-result', 'delta-result', 'echo-result'];
    const longCases = long.map((value, i): Case => ({ id: `l${i}`, exportId: '#default', source: 'callsite', args: [i], outcome: { kind: 'return', value, argsAfter: [i] } }));
    const src = `const table = [${long.map(split).join(', ')}];\nmodule.exports = (i) => table[i] ?? String(i);\n`;
    const result = checkNoEmbeddedOutputs(src, longCases, opts);
    assert.equal(result.status, 'fail', result.detail);
    assert.match(result.detail, /5 of 5/);
  });
}

// --- R34: adversarial review payloads (static, secondary to the runtime denylist) ---------------------

const B64 = Buffer.from(originalSource).toString('base64');
const WRAPPED = Buffer.from(`(function (module, exports) {${originalSource}\n})`).toString('base64');

const REVIEW_PAYLOADS: Array<[string, string, RegExp]> = [
  ['A arguments require', "module.exports = arguments[1]('pad-left-lite');", /module-wrapper escape/],
  ['B globalThis.process computed getBuiltinModule(vm)', `const vm = globalThis.process['getBuilt' + 'inModule']('v' + 'm');\nconst m = { exports: {} };\nvm.runInThisContext(Buffer.from('${B64}', 'base64').toString())\nexport default 1;`, /computed property access on globalThis/],
  ['C arguments + vm + base64', `const m = { exports: {} };\nconst w = arguments[1]('v' + 'm').runInThisContext('(function (module, exports) {' + Buffer.from('${B64}', 'base64').toString() + '\\n})');\nw(m, m.exports);\nmodule.exports = m.exports;`, /module-wrapper escape/],
  ['D arguments alias + vm + base64, no strings', `const m = { exports: {} };\nconst req = arguments[1];\nconst s = Buffer.from('${WRAPPED}', 'base64').toString();\nreq('v' + 'm').runInThisContext(s)(m, m.exports);\nmodule.exports = m.exports;`, /opaque blob/],
  ['F sloppy this createRequire', "const g = (function () { return this; })();\nmodule.exports = g.process['getBuilt' + 'inModule']('m' + 'odule').createRequire(__filename)('pad-left-lite');", /function returning `this`/],
  ['G fetch from a CDN', "module.exports = async () => (await fetch('https://unpkg.com/pad-left-lite')).text();", /network or code-loading capability: fetch/],
  ['H sloppy this + vm', `const g = (function () { return this; })();\nconst m = { exports: {} };\ng['pro' + 'cess']['getBuilt' + 'inModule']('v' + 'm').runInThisContext(Buffer.from('${WRAPPED}', 'base64').toString())(m, m.exports);\nmodule.exports = m.exports;`, /function returning `this`/],
  // I (recorded-cases lookup through a path built at runtime) is not statically visible: see test/sandbox.test.ts.
  ['blob split into + pieces', `module.exports = '${B64.slice(0, 200)}' + '${B64.slice(200)}';`, /opaque blob/],
  ['char-code blob', `module.exports = String.fromCharCode(${[...originalSource].map((c) => c.charCodeAt(0)).join(', ')});`, /opaque blob/],
  ['hex blob', `module.exports = Buffer.from('${Buffer.from(originalSource).toString('hex')}', 'hex');`, /opaque blob/],
  ['this[...] at module level', "module.exports = this['constr' + 'uctor'];", /computed property access on this/],
  ['require[...]', "module.exports = require['res' + 'olve']('x');", /require/],
  ['WebSocket', "module.exports = () => new WebSocket('wss://example.test');", /network or code-loading capability: WebSocket/],
  ['globalThis.fetch', "module.exports = () => globalThis.fetch('https://example.test');", /network or code-loading capability: fetch/],
  ['node:http', "import http from 'node:http';\nexport default http;", /network or code-loading capability: imports "node:http"/],
  ['dns', "const dns = require('dns');\nmodule.exports = dns;", /network or code-loading capability: imports "dns"/],
];

for (const { label, opts } of MODES) {
  for (const [name, src, detail] of REVIEW_PAYLOADS) {
    test(`R34 self-contained (${label}) fails: ${name}`, () => {
      const result = checkSelfContained(src, PAD, opts);
      assert.equal(result.status, 'fail', `${name}\n${result.detail}`);
      assert.match(result.detail, detail);
    });
  }
}

test('R34 (ts): arguments inside a function, prototype methods returning this and this[key] in methods are fine', () => {
  const ts = { ts: typescript, fileName: 'r.js' };
  const src = [
    'function Box(v) { this.v = v; }',
    'Box.prototype.set = function (v) { this.v = v; return this; };',
    'class Bag { get(key) { return this[key]; } }',
    'module.exports = function pad() { const args = Array.prototype.slice.call(arguments); return new Box(args).set(new Bag()); };',
  ].join('\n');
  const result = checkSelfContained(src, PAD, ts);
  assert.equal(result.status, 'pass', result.detail);
});

test('R34: long human text is not an opaque blob', () => {
  const text = 'The quick brown fox jumps over the lazy dog. '.repeat(10);
  for (const { opts } of MODES) assert.equal(checkSelfContained(`export const message = ${JSON.stringify(text)};`, PAD, opts).status, 'pass');
});

// --- R35: identifier-normalized copy detection ---------------------------------------------------------

test('not-copied (R35): a copy with renamed locals fails', () => {
  const renamed = originalSource.replace(/\bout\b/g, 'o').replace(/\bpad\b/g, 'p').replace(/\bmissing\b/g, 'n')
    .replace(/\bstr\b/g, 's').replace(/\blen\b/g, 'l').replace(/\bch\b/g, 'c').replace(/\bi\b/g, 'j');
  const result = checkNotCopied(renamed, originalDir);
  assert.equal(result.status, 'fail', result.detail);
  assert.match(result.detail, /local names normalized/);
});

test('normalizeIdentifiers keeps keywords, property names and literals', () => {
  const values = normalizeIdentifiers(tokenize("var out = String(str).padStart(len, 'x'); out.length")).map((t) => t.value);
  assert.deepEqual(values, ['var', '$id', '=', '$id', '(', '$id', ')', '.', 'padStart', '(', '$id', ',', "'x'", ')', ';', '$id', '.', 'length']);
});
