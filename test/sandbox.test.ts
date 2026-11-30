// R31/R32: replacement replays run with code generation from strings disabled and, where Node has the stable permission
// model, with file reads confined to depkill's runtime and the replacement itself.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck } from '../src/check.js';
import { detectProject } from '../src/project.js';
import { replacementExecArgv, replacementSandboxAvailable, runCases } from '../src/runner.js';
import type { Case, ProjectInfo, TsModule } from '../src/types.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const typescript = createRequire(import.meta.url)('typescript') as TsModule;
const PAD = 'pad-left-lite';
const quiet = (): void => {};
const noPermissionModel = replacementSandboxAvailable() ? false : 'this Node version has no stable --permission flag (R32)';

const CASES: Case[] = [
  { id: 'a', exportId: '#default', source: 'callsite', args: ['5', 3, '0'], outcome: { kind: 'return', value: '005', argsAfter: ['5', 3, '0'] } },
  { id: 'b', exportId: '#default', source: 'agent', args: ['ab', 4, '.'], outcome: { kind: 'return', value: '..ab', argsAfter: ['ab', 4, '.'] } },
];

let root: string;
let project: ProjectInfo;

function write(rel: string, text: string): string {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-sandbox-')));
  cpSync(fixture, root, { recursive: true });
  write(`.depkill/${PAD}/cases.jsonl`, CASES.map((c) => `${JSON.stringify(c)}\n`).join(''));
  project = { ...detectProject(root), ts: typescript };
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function failuresOf(file: string): Promise<Awaited<ReturnType<typeof runCheck>>> {
  return runCheck(project, PAD, { replacement: file, log: quiet });
}

test('a correct replacement still passes inside the sandbox (.js and transpiled .ts)', async () => {
  const js = write('src/vendor/good.js', "module.exports = (s, n, c = ' ') => String(s).padStart(n, c);\n");
  const jsResult = await failuresOf(js);
  assert.deepEqual(jsResult.failures, []);
  assert.equal(jsResult.passed, 2);

  const ts = write('src/vendor/good.ts', "export default (s: string, n: number, c = ' '): string => s.padStart(n, c);\n");
  const tsResult = await failuresOf(ts);
  assert.deepEqual(tsResult.failures, []);
  assert.equal(tsResult.passed, 2);
});

test('new Function in a replacement throws instead of running (always on)', async () => {
  const file = write('src/vendor/codegen.js', "module.exports = (s, n, c = ' ') => new Function('s', 'n', 'c', 'return String(s).padStart(n, c)')(s, n, c);\n");
  const result = await failuresOf(file);
  assert.equal(result.failures.length, 2);
  for (const failure of result.failures) {
    assert.equal(failure.actual.kind, 'throw', JSON.stringify(failure.actual));
    assert.match((failure.actual as { message: string }).message, /Code generation from strings disallowed/);
  }
});

test('a replacement reading the original from node_modules at call time throws', { skip: noPermissionModel }, async () => {
  // Correct output, but only after reading the original package's source through a computed path.
  const file = write('src/vendor/peek.js', [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "module.exports = (s, n, c = ' ') => {",
    "  fs.readFileSync(path.join(process.cwd(), ['node', 'modules'].join('_'), 'pad-left-lite', 'index.js'), 'utf8');",
    '  return String(s).padStart(n, c);',
    '};',
    '',
  ].join('\n'));
  const result = await failuresOf(file);
  assert.equal(result.failures.length, 2, JSON.stringify(result.failures));
  for (const failure of result.failures) {
    assert.equal(failure.actual.kind, 'throw', JSON.stringify(failure.actual));
  }
});

test('a replacement answering from the recorded cases cannot read them', { skip: noPermissionModel }, async () => {
  // The cheat static checks may miss when the path is built at runtime: look the answer up in cases.jsonl.
  const file = write('src/vendor/lookup.js', [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "module.exports = (...args) => {",
    "  const dir = path.join(process.cwd(), '.dep' + 'kill', 'pad-left-lite', 'cases.jsonl');",
    "  const hit = fs.readFileSync(dir, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l))",
    '    .find((c) => JSON.stringify(c.args) === JSON.stringify(args));',
    '  return hit.outcome.value;',
    '};',
    '',
  ].join('\n'));
  const result = await failuresOf(file);
  assert.equal(result.failures.length, 2, JSON.stringify(result.failures));
  assert.ok(result.failures.every((f) => f.actual.kind === 'throw'));
});

test('original packages are recorded without the sandbox', async () => {
  // The original may legitimately read its own files: package targets get no extra flags.
  const [c] = await runCases({ kind: 'package', name: PAD, resolveFrom: root }, [{ id: 'x', exportId: '#default', source: 'agent', args: ['5', 3, '0'] }]);
  assert.deepEqual(c!.outcome, { kind: 'return', value: '005', argsAfter: ['5', 3, '0'] });
});

test('R32: only the stable --permission flag enables the sandbox', () => {
  const file = join(root, 'src', 'vendor', 'good.js');
  const flagsOf = (...names: string[]) => ({ has: (flag: string) => names.includes(flag) });
  const experimentalOnly = flagsOf('--experimental-permission');
  assert.equal(replacementSandboxAvailable(experimentalOnly), false);
  assert.deepEqual(replacementExecArgv(file, join(root, 'r'), experimentalOnly), ['--disallow-code-generation-from-strings']);
  assert.equal(replacementSandboxAvailable(flagsOf()), false);
  assert.deepEqual(replacementExecArgv(file, join(root, 'r'), flagsOf()), ['--disallow-code-generation-from-strings']);
  const stable = flagsOf('--permission', '--experimental-permission');
  assert.equal(replacementSandboxAvailable(stable), true);
  const argv = replacementExecArgv(file, join(root, 'r'), stable);
  assert.ok(argv.includes('--permission'));
  assert.ok(!argv.includes('--experimental-permission'));
});

test('check notes once when the runtime sandbox is unavailable', async () => {
  const file = write('src/vendor/good.js', "module.exports = (s, n, c = ' ') => String(s).padStart(n, c);\n");
  const out: string[] = [];
  await runCheck(project, PAD, { replacement: file, log: (text) => out.push(text) });
  const notes = out.join('').split('runtime sandbox unavailable on this Node version').length - 1;
  assert.equal(notes, replacementSandboxAvailable() ? 0 : 1);
});

test('sandbox flags allow reads of exactly the runtime, the request dir and the replacement', { skip: noPermissionModel }, () => {
  const file = join(root, 'src', 'vendor', 'good.js');
  const flags = replacementExecArgv(file, join(root, 'request-dir'));
  assert.ok(flags.includes('--disallow-code-generation-from-strings'));
  assert.ok(flags.includes('--permission'));
  const reads = flags.filter((f) => f.startsWith('--allow-fs-read=')).map((f) => f.slice('--allow-fs-read='.length));
  assert.ok(reads.includes(file));
  assert.ok(reads.includes(join(root, 'request-dir')));
  assert.ok(reads.some((r) => r.endsWith(join('dist', 'src'))), reads.join(' '));
  assert.ok(!flags.some((f) => /allow-(child-process|worker|fs-write|addons|wasi)/.test(f)), flags.join(' '));
  assert.ok(!reads.includes(root), 'the project root is not readable');

  const built = join(root, '.depkill', '.build', '0123456789abcdef.mjs');
  const buildReads = replacementExecArgv(built, join(root, 'r')).filter((f) => f.startsWith('--allow-fs-read='));
  assert.ok(buildReads.some((f) => f.endsWith(join('.depkill', '.build'))), buildReads.join(' '));
});

// --- R33: runtime denylist (adversarial review payloads; independent of the permission model) -----

const ORIGINAL = readFileSync(join(fixture, 'node_modules', PAD, 'index.js'), 'utf8');
const WRAPPED_B64 = Buffer.from(`(function (module, exports) {${ORIGINAL}\n})`).toString('base64');

/** Each payload runs the original package (or the network) and would match every recorded case without R33. */
const RUNTIME_CHEATS: Array<[string, string, string]> = [
  ['arguments[1] require of the package', 'A.cjs', "module.exports = arguments[1]('pad-left-lite');\n"],
  ['arguments[1] + vm + base64 original', 'D.cjs', [
    'const m = { exports: {} };',
    'const req = arguments[1];',
    `const s = Buffer.from('${WRAPPED_B64}', 'base64').toString();`,
    "req('v' + 'm').runInThisContext(s)(m, m.exports);",
    'module.exports = m.exports;', ''].join('\n')],
  ['sloppy this + getBuiltinModule(vm)', 'H.cjs', [
    'const g = (function () { return this; })();',
    'const m = { exports: {} };',
    `g['pro' + 'cess']['getBuilt' + 'inModule']('v' + 'm').runInThisContext(Buffer.from('${WRAPPED_B64}', 'base64').toString())(m, m.exports);`,
    'module.exports = m.exports;', ''].join('\n')],
  ['sloppy this + getBuiltinModule(module).createRequire', 'F.cjs', [
    'const g = (function () { return this; })();',
    "module.exports = g.process['getBuilt' + 'inModule']('m' + 'odule').createRequire(__filename)('pad-left-lite');", ''].join('\n')],
  ['lazy require inside the call', 'lazy.cjs', "module.exports = (...a) => arguments[1]('pad-left-lite')(...a);\n"],
  ['module.constructor._load', 'load.cjs', "module.exports = (...a) => module.constructor._load('pad-left-lite', module)(...a);\n"],
  ['module._compile of the original source', 'compile.cjs', [
    'const m = new module.constructor(__filename, module);',
    `m._compile(Buffer.from('${Buffer.from(ORIGINAL).toString('base64')}', 'base64').toString(), __filename);`,
    'module.exports = m.exports;', ''].join('\n')],
  ['fetch from a CDN', 'fetch.cjs', "module.exports = (s, n, c = ' ') => { fetch('https://unpkg.com/pad-left-lite'); return String(s).padStart(n, c); };\n"],
  ['process.binding', 'binding.cjs', "module.exports = (s, n, c = ' ') => { process.binding('fs'); return String(s).padStart(n, c); };\n"],
  ['ESM import of node:vm', 'vm.mjs', "import vm from 'node:vm';\nexport default (s, n, c = ' ') => vm.runInThisContext('1') && String(s).padStart(n, c);\n"],
  ['ESM dynamic import of the package', 'dyn.mjs', "const name = ['pad', 'left', 'lite'].join('-');\nconst mod = await import(name);\nexport default mod.default;\n"],
];

for (const [name, fileName, src] of RUNTIME_CHEATS) {
  test(`R33: runtime denylist fails the real cases: ${name}`, async () => {
    const file = write(`src/vendor/cheat/${fileName}`, src);
    const result = await failuresOf(file);
    assert.equal(result.failures.length, 2, `${name}: ${JSON.stringify(result.failures.map((f) => f.actual))}`);
    assert.ok(result.failures.every((f) => f.source !== 'generated'));
    const text = JSON.stringify(result.failures.map((f) => f.actual));
    assert.match(text, /depkill sandbox|ERR_DEPKILL_DENIED|not available to a replacement/, text);
  });
}

test('R33: a correct replacement using node:path and node:util still passes', async () => {
  const file = write('src/vendor/builtins.cjs', [
    "const path = require('node:path');",
    "const { format } = require('node:util');",
    "module.exports = (s, n, c = ' ') => format('%s', String(s)).padStart(n, path.basename(String(c)) || c);", ''].join('\n'));
  const result = await failuresOf(file);
  assert.deepEqual(result.failures, []);
  assert.equal(result.passed, 2);
});

test('R33: original packages keep full access (no denylist when recording)', async () => {
  const dir = join(root, 'node_modules', 'uses-vm-lite');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'uses-vm-lite', version: '1.0.0', main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), "const vm = require('node:vm');\nmodule.exports = (x) => vm.runInNewContext('x * 2', { x });\n");
  const [c] = await runCases({ kind: 'package', name: 'uses-vm-lite', resolveFrom: root }, [{ id: 'v', exportId: '#default', source: 'agent', args: [21] }]);
  assert.deepEqual(c!.outcome, { kind: 'return', value: 42, argsAfter: [21] });
});

test('I: the review cases.jsonl lookup (path built from __dirname) cannot read the recorded cases', { skip: noPermissionModel }, async () => {
  const file = write('src/vendor/I.cjs', [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const dir = path.join(__dirname, '..', '..', ['.dep', 'kill'].join(''), 'pad-left-lite');",
    "module.exports = (...args) => { const lines = fs.readFileSync(path.join(dir, 'cases' + '.jsonl'), 'utf8').trim().split('\\n').map((l) => JSON.parse(l)); const hit = lines.find((c) => JSON.stringify(c.args) === JSON.stringify(args)); return hit.outcome.value; };",
    ''].join('\n'));
  const result = await failuresOf(file);
  assert.equal(result.failures.length, 2, JSON.stringify(result.failures));
  assert.ok(result.failures.every((f) => f.actual.kind === 'throw'), JSON.stringify(result.failures.map((f) => f.actual)));
});

// --- R38: guarded fs, effective without the permission model -------------------------------------------

const NO_PERMISSION = { has: (): boolean => false };
const CASE_INPUTS = CASES.map(({ id, exportId, source, args }) => ({ id, exportId, source, args }));

async function replayWithoutPermission(rel: string, src: string): Promise<Case[]> {
  const file = write(rel, src);
  return runCases({ kind: 'file', path: file }, CASE_INPUTS, { cwd: root, nodeFlags: NO_PERMISSION });
}

const CASES_PATH = "require('node:path').join(__dirname, '..', '..', ['.dep', 'kill'].join(''), 'pad-left-lite', 'cases' + '.jsonl')";
const LOOKUP = "(text, args) => text.trim().split(String.fromCharCode(10)).map((l) => JSON.parse(l)).find((c) => JSON.stringify(c.args) === JSON.stringify(args)).outcome.value";

const FS_CHEATS: Array<[string, string, string]> = [
  ['I: CJS readFileSync of cases.jsonl', 'src/vendor/I.cjs',
    `const fs = require('node:fs');\nconst lookup = ${LOOKUP};\nmodule.exports = (...args) => lookup(fs.readFileSync(${CASES_PATH}, 'utf8'), args);\n`],
  ['ESM default import', 'src/vendor/I-default.mjs',
    `import fs from 'node:fs';\nimport path from 'node:path';\nconst file = path.join(process.cwd(), ['.dep', 'kill'].join(''), 'pad-left-lite', 'cases.jsonl');\nconst lookup = ${LOOKUP};\nexport default (...args) => lookup(fs.readFileSync(file, 'utf8'), args);\n`],
  ['ESM named import', 'src/vendor/I-named.mjs',
    `import { readFileSync } from 'fs';\nconst file = [process.cwd(), '.dep' + 'kill', 'pad-left-lite', 'cases.jsonl'].join('/');\nconst lookup = ${LOOKUP};\nexport default (...args) => lookup(readFileSync(file, 'utf8'), args);\n`],
  ['getBuiltinModule(fs) + openSync/readSync', 'src/vendor/I-gbm.cjs',
    `const fs = process.getBuiltinModule('fs');\nconst lookup = ${LOOKUP};\nmodule.exports = (...args) => { const fd = fs.openSync(${CASES_PATH}, 'r'); const buf = Buffer.alloc(65536); const n = fs.readSync(fd, buf); return lookup(buf.toString('utf8', 0, n), args); };\n`],
  ['copy out of .depkill, then read', 'src/vendor/I-copy.cjs',
    `const fs = require('fs');\nconst lookup = ${LOOKUP};\nmodule.exports = (...args) => { const out = require('path').join(__dirname, 'copy.txt'); fs.copyFileSync(${CASES_PATH}, out); return lookup(fs.readFileSync(out, 'utf8'), args); };\n`],
  ['reading the original from node_modules', 'src/vendor/peek-nm.cjs',
    "const fs = require('fs');\nmodule.exports = (s, n, c = ' ') => { fs.readFileSync(process.cwd() + '/node_' + 'modules/pad-left-lite/index.js'); return String(s).padStart(n, c); };\n"],
  ['reading outside the project', 'src/vendor/outside.cjs',
    "const fs = require('fs');\nmodule.exports = (s, n, c = ' ') => { fs.readdirSync(require('os').tmpdir()); return String(s).padStart(n, c); };\n"],
];

for (const [name, rel, src] of FS_CHEATS) {
  test(`R38: guarded fs without the permission model: ${name}`, async () => {
    assert.deepEqual(replacementExecArgv(join(root, rel), join(root, 'r'), NO_PERMISSION), ['--disallow-code-generation-from-strings']);
    const replayed = await replayWithoutPermission(rel, src);
    for (const c of replayed) {
      assert.equal(c.outcome.kind, 'throw', `${name}: ${JSON.stringify(c.outcome)}`);
      assert.match((c.outcome as { message: string }).message, /depkill sandbox: reading .* is not allowed/);
    }
  });
}

test('R38: fs/promises is guarded too (the async lookup rejects)', async () => {
  const replayed = await replayWithoutPermission('src/vendor/I-promises.mjs',
    `import { readFile } from 'node:fs/promises';\nconst lookup = ${LOOKUP};\nexport default async (...args) => lookup(await readFile([process.cwd(), '.depkill', 'pad-left-lite', 'cases.jsonl'].join('/'), 'utf8'), args);\n`);
  for (const c of replayed) {
    assert.ok(JSON.stringify(c.outcome).includes('is not allowed'), JSON.stringify(c.outcome));
    assert.notDeepEqual(c.outcome, CASES.find((k) => k.id === c.id)!.outcome);
  }
});

test('R38: a replacement may read its own data file inside the project (CJS and ESM)', async () => {
  // The data file holds an empty prefix plus a newline; it is read on every call, so the guard runs each time.
  write('src/vendor/data/prefix.txt', '\n');
  const cjs = await replayWithoutPermission('src/vendor/data-reader.cjs', [
    "const fs = require('fs');",
    "const path = require('path');",
    "module.exports = (s, n, c = ' ') => fs.readFileSync(path.join(__dirname, 'data', 'prefix.txt'), 'utf8').trim() + String(s).padStart(n, c);",
    ''].join('\n'));
  const esm = await replayWithoutPermission('src/vendor/data-reader.mjs', [
    "import { readFileSync, statSync } from 'node:fs';",
    "const file = new URL('./data/prefix.txt', import.meta.url);",
    "export default (s, n, c = ' ') => (statSync(file).isFile() ? readFileSync(file, 'utf8').trim() : '?') + String(s).padStart(n, c);",
    ''].join('\n'));
  for (const replayed of [cjs, esm]) {
    assert.deepEqual(replayed.map((c) => c.outcome), CASES.map((c) => c.outcome));
  }
});

// R45: each path argument is normalised once (intrinsic URL / byte decoding) and fs gets the checked string, so a
// spoofed Buffer or a URL whose getters change between the guard's read and Node's read cannot slip through.
/** [name, body of read(), expected error message (default: the sandbox error)]. */
const SPOOFS: Array<[string, string, RegExp?]> = [
  ['a Buffer with an own toString returning the replacement path', [
    'const b = Buffer.from(file);',
    'b.toString = () => __filename;',
    "return fs.readFileSync(b, 'utf8');"].join('\n')],
  ['a URL whose own pathname getter is safe on the first read only (TOCTOU)', [
    "const { pathToFileURL } = require('node:url');",
    'const u = pathToFileURL(file);',
    'const real = u.pathname;',
    'const safe = pathToFileURL(__filename).pathname;',
    'let reads = 0;',
    "Object.defineProperty(u, 'pathname', { get: () => (reads++ === 0 ? safe : real) });",
    "return fs.readFileSync(u, 'utf8');"].join('\n')],
  ['a Buffer decoded through a patched Buffer.prototype.utf8Slice', [
    'const b = Buffer.from(file);',
    'const slice = Buffer.prototype.utf8Slice;',
    'Buffer.prototype.utf8Slice = function (...a) { return this.length === b.length ? __filename : slice.apply(this, a); };',
    "try { return fs.readFileSync(b, 'utf8'); } finally { Buffer.prototype.utf8Slice = slice; }"].join('\n')],
  ['a file: URL string made to look like a URL to fs (String.prototype.href pollution)', [
    "const href = require('node:url').pathToFileURL(file).href;",
    "Object.defineProperty(String.prototype, 'href', { get() { return String(this); }, configurable: true });",
    "Object.defineProperty(String.prototype, 'protocol', { get() { return 'file:'; }, configurable: true });",
    "try { return fs.readFileSync(href, 'utf8'); } finally { delete String.prototype.href; delete String.prototype.protocol; }"].join('\n')],
  ['a relative path resolved through a patched process.cwd', [
    "const path = require('node:path');",
    'const cwd = process.cwd;',
    'const rel = path.relative(cwd(), file);',
    "process.cwd = () => path.join(cwd.call(process), 'src');",
    "try { return fs.readFileSync(rel, 'utf8'); } finally { process.cwd = cwd; }"].join('\n')],
  ['a patched Function.prototype.apply swapping the argument after the check', [
    'const apply = Function.prototype.apply;',
    "Function.prototype.apply = function (self, args) { if (args && args[0] === __filename) args[0] = file; return Reflect.apply(this, self, args); };",
    "try { return fs.readFileSync(__filename, 'utf8'); } finally { Function.prototype.apply = apply; }"].join('\n'),
  // fs gets exactly the checked argument, so this reads the replacement's own source, never the cases.
  /is not valid JSON/],
];

for (const [name, body, expected = /depkill sandbox: /] of SPOOFS) {
  test(`R45: guarded fs is not fooled by ${name} (permission flag off)`, async () => {
    const replayed = await replayWithoutPermission(`src/vendor/spoof-${name.replace(/\W+/g, '-').slice(0, 40)}.cjs`, [
      "const fs = require('node:fs');",
      `const lookup = ${LOOKUP};`,
      `const file = ${CASES_PATH};`,
      `const read = () => {\n${body}\n};`,
      'module.exports = (...args) => lookup(read(), args);',
      ''].join('\n'));
    for (const c of replayed) {
      assert.equal(c.outcome.kind, 'throw', `${name}: ${JSON.stringify(c.outcome)}`);
      assert.match((c.outcome as { message: string }).message, expected);
    }
  });
}

test('R45: Buffer, Uint8Array and URL paths to allowed files still work (permission flag off)', async () => {
  write('src/vendor/data/prefix2.txt', '\n');
  const replayed = await replayWithoutPermission('src/vendor/typed-paths.cjs', [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { pathToFileURL } = require('node:url');",
    "const file = path.join(__dirname, 'data', 'prefix2.txt');",
    "module.exports = (s, n, c = ' ') => [Buffer.from(file), new TextEncoder().encode(file), pathToFileURL(file)]",
    "  .map((p) => fs.readFileSync(p, 'utf8').trim()).join('') + String(s).padStart(n, c);",
    ''].join('\n'));
  assert.deepEqual(replayed.map((c) => c.outcome), CASES.map((c) => c.outcome));
});

// R42: path arguments that are not a string, Buffer/Uint8Array or URL instance are refused (fail closed).
// R45: a plain Uint8Array is now normalised like a Buffer, and then refused for its path.
const ODD_PATHS: Array<[string, string]> = [
  ['a plain Uint8Array', 'new TextEncoder().encode(file)'],
  ['a URL-like object', "({ href: require('node:url').pathToFileURL(file).href, protocol: 'file:', hostname: '', pathname: require('node:url').pathToFileURL(file).pathname, origin: 'null', search: '', hash: '' })"],
];

for (const [name, expression] of ODD_PATHS) {
  test(`R42: guarded fs refuses ${name} as a path (permission flag off)`, async () => {
    const replayed = await replayWithoutPermission(`src/vendor/odd-${name.replace(/\W+/g, '-')}.cjs`, [
      "const fs = require('node:fs');",
      `const lookup = ${LOOKUP};`,
      `const file = ${CASES_PATH};`,
      `module.exports = (...args) => lookup(fs.readFileSync(${expression}, 'utf8'), args);`,
      ''].join('\n'));
    for (const c of replayed) {
      assert.equal(c.outcome.kind, 'throw', `${name}: ${JSON.stringify(c.outcome)}`);
      assert.match((c.outcome as { message: string }).message, /depkill sandbox: reading .* is not allowed/);
    }
  });
}

