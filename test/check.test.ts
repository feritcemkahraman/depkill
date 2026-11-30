import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { renderCheck, runCheck } from '../src/check.js';
import { detectProject } from '../src/project.js';
import { runRecord } from '../src/record.js';
import { runCases } from '../src/runner.js';
import { loadableReplacement, resolveReplacement, resolveReplacementFiles } from '../src/replacement.js';
import { DepkillError, type Case, type CheckResult, type ProjectInfo, type TsModule } from '../src/types.js';
import { readJson } from '../src/util/fs.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const typescript = createRequire(import.meta.url)('typescript') as TsModule;
const temps: string[] = [];
const quiet = (): void => {};

const CORRECT_TS = "export default function padLeft(s: string, n: number, c = ' ') { return s.padStart(n, c) }\n";
const BUGGY_TS = 'export default function padLeft(s: string, n: number, c?: string) { return s.padStart(n) }\n';

/** Recorded with call-site inputs only (R23). */
let recorded: string;
let project: ProjectInfo;

function fixtureCopy(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-')));
  temps.push(dir);
  cpSync(fixture, dir, { recursive: true });
  return dir;
}

function write(root: string, rel: string, text: string): string {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function writeConfig(root: string, pkg: string, config: unknown): void {
  write(root, `.depkill/${pkg}/config.json`, JSON.stringify(config));
}

function writeCases(root: string, pkg: string, cases: Case[]): void {
  write(root, `.depkill/${pkg}/cases.jsonl`, cases.map((c) => `${JSON.stringify(c)}\n`).join(''));
}

before(async () => {
  recorded = fixtureCopy();
  project = { ...detectProject(recorded), ts: typescript };
  await runRecord(project, 'pad-left-lite', { maxGenerated: 0, log: quiet });
});

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

// --- brief cases ---------------------------------------------------------------------------------

test('a correct .ts replacement configured in config.json matches every recorded case', async () => {
  write(recorded, 'src/vendor/pad-left.ts', CORRECT_TS);
  writeConfig(recorded, 'pad-left-lite', { replacement: 'src/vendor/pad-left.ts' });
  const result = await runCheck(project, 'pad-left-lite', { log: quiet });
  assert.equal(result.pkg, 'pad-left-lite');
  assert.ok(result.total >= 1);
  assert.deepEqual(result.failures, []);
  assert.equal(result.passed, result.total);
  assert.deepEqual(readJson<CheckResult>(join(recorded, '.depkill', 'pad-left-lite', 'check.json')), result);
  const built = readdirSync(join(recorded, '.depkill', '.build'));
  assert.ok(built.some((name) => /^[0-9a-f]{16}\.mjs$/.test(name)), built.join(','));
});

test('a buggy replacement (ignores ch) fails the call-site case', async () => {
  const buggy = write(recorded, 'src/vendor/pad-left-buggy.ts', BUGGY_TS);
  const result = await runCheck(project, 'pad-left-lite', { replacement: buggy, log: quiet });
  const failure = result.failures.find((f) => f.source === 'callsite');
  assert.ok(failure, JSON.stringify(result));
  assert.equal(failure.exportId, '#default');
  assert.deepEqual(failure.expected, { kind: 'return', value: '005', argsAfter: ['5', 3, '0'] });
  assert.deepEqual(failure.actual, { kind: 'return', value: '  5', argsAfter: ['5', 3, '0'] });
  assert.equal(result.passed + result.failures.length, result.total);
});

test('no config and no override is a DepkillError explaining how to set it', async () => {
  const root = fixtureCopy();
  writeCases(root, 'pad-left-lite', [
    { id: 'a', exportId: '#default', source: 'agent', args: ['1', 2], outcome: { kind: 'return', value: ' 1', argsAfter: ['1', 2] } },
  ]);
  const p = { ...detectProject(root), ts: null };
  await assert.rejects(runCheck(p, 'pad-left-lite', { log: quiet }),
    (error: unknown) => error instanceof DepkillError && error.exitCode === 2 && /config\.json/.test(error.message) && /--replacement/.test(error.message));
  assert.throws(() => resolveReplacement(p, 'pad-left-lite'), DepkillError);
});

test('a .js replacement runs without TypeScript; a .ts one needs it', async () => {
  const p = { ...project, ts: null };
  const js = write(recorded, 'src/vendor/pad-left-plain.js', "module.exports = function padLeft(s, n, c = ' ') { return String(s).padStart(n, c); };\n");
  assert.equal(loadableReplacement(p, js), js);
  const result = await runCheck(p, 'pad-left-lite', { replacement: js, log: quiet });
  assert.deepEqual(result.failures, []);
  assert.ok(result.total >= 1);

  const ts = write(recorded, 'src/vendor/pad-left-nots.ts', CORRECT_TS);
  assert.throws(() => loadableReplacement(p, ts), (error: unknown) => error instanceof DepkillError && /install typescript or write the replacement in JS/.test(error.message));
  await assert.rejects(runCheck(p, 'pad-left-lite', { replacement: ts, log: quiet }), DepkillError);
});

// --- R23: generated corpus ------------------------------------------------------------------------

test('with generated cases the padStart replacement fails only generated cases', async () => {
  const root = fixtureCopy();
  write(root, '.depkill/pad-left-lite/inputs.mjs', "export default { '#default': [['ab', 4, '.']] };\n");
  const p = { ...detectProject(root), ts: typescript };
  // 100, not fewer: with the seeded generator the first padStart mismatches are generated case 63
  // (['a', 1.5, '0']: the loop pads twice, padStart once) and case 87 (['', 1, 'ÜñíçødÉ']: the loop prepends the
  // whole fill, padStart cuts it to 1 char). 20 or 40 generated cases contain no mismatch at all.
  await runRecord(p, 'pad-left-lite', { maxGenerated: 100, caseTimeoutMs: 500, log: quiet });
  const file = write(root, 'src/vendor/pad-left.ts', CORRECT_TS);
  const result = await runCheck(p, 'pad-left-lite', { replacement: file, log: quiet });
  assert.ok(result.failures.some((f) => f.source === 'generated'), JSON.stringify(result.failures.map((f) => f.source)));
  assert.deepEqual(result.failures.filter((f) => f.source !== 'generated'), []);
  assert.ok(result.passed >= 2, 'the callsite and agent cases were compared and passed');
});

// --- replay semantics (hand-written cases) --------------------------------------------------------

test('skips unsupported/nondeterministic originals and fails missing exports, nondeterminism, async and subpaths', async () => {
  const root = fixtureCopy();
  const ret = (value: Case['args'][number], argsAfter: Case['args']) => ({ kind: 'return' as const, value, argsAfter });
  writeCases(root, 'esm-only-lite', [
    { id: 'ok', exportId: '#slug', source: 'callsite', args: ['A B'], outcome: ret('a-b', ['A B']) },
    { id: 'throws', exportId: '#boom', source: 'agent', args: [], outcome: { kind: 'throw', name: 'TypeError', message: 'bad' } },
    { id: 'skip-u', exportId: '#hang', source: 'callsite', args: [], outcome: { kind: 'unsupported', reason: 'timeout' } },
    { id: 'skip-n', exportId: '#rand', source: 'callsite', args: [], outcome: { kind: 'nondeterministic' } },
    { id: 'gone-0', exportId: '#version', source: 'agent', args: [], outcome: ret('1.0.0', []) },
    { id: 'gone-1', exportId: '#gone', source: 'agent', args: [1], outcome: ret(2, [1]) },
    { id: 'flaky', exportId: '#stamp', source: 'agent', args: [], outcome: ret(1, []) },
    { id: 'async', exportId: '#later', source: 'agent', args: [1], outcome: ret({ $async: 'fulfilled', value: 2 }, [1]) },
    { id: 'sub', exportId: '/sub#default', source: 'callsite', args: [{ a: 1 }, 'a'], outcome: ret(1, [{ a: 1 }, 'a']) },
  ]);
  write(root, 'src/vendor/esm.mjs', [
    "export function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-'); }",
    "export function boom() { throw new TypeError('bad'); }",
    'export function stamp() { return Math.random(); }',
    'export function later(x) { return x + 1; }',
  ].join('\n'));
  writeConfig(root, 'esm-only-lite', { replacement: 'src/vendor/esm.mjs' });
  const p = { ...detectProject(root), ts: null };

  const result = await runCheck(p, 'esm-only-lite', { log: quiet });
  assert.equal(result.total, 7);
  assert.equal(result.skipped, 2);
  assert.equal(result.passed, 2);
  const actual = Object.fromEntries(result.failures.map((f) => [f.caseId, f.actual]));
  assert.deepEqual(Object.keys(actual).sort(), ['async', 'flaky', 'gone-0', 'gone-1', 'sub']);
  assert.deepEqual(actual['gone-0'], { kind: 'unsupported', reason: 'export not found' });
  assert.deepEqual(actual['gone-1'], { kind: 'unsupported', reason: 'export not found' });
  assert.deepEqual(actual.flaky, { kind: 'nondeterministic' });
  assert.deepEqual(actual.async, ret(2, [1]));
  assert.deepEqual(actual.sub, { kind: 'unsupported', reason: 'no replacement for /sub' });

  // A configured subpath file serves the /sub cases.
  write(root, 'src/vendor/esm-sub.mjs', 'export default function get(o, k) { return o[k]; }');
  writeConfig(root, 'esm-only-lite', { replacement: 'src/vendor/esm.mjs', subpaths: { '/sub': 'src/vendor/esm-sub.mjs' } });
  const again = await runCheck(p, 'esm-only-lite', { log: quiet });
  assert.ok(!again.failures.some((f) => f.caseId === 'sub'));
  assert.equal(again.passed, 3);
});

test('a replacement that fails to load fails every case instead of skipping it', async () => {
  const root = fixtureCopy();
  writeCases(root, 'pad-left-lite', [
    { id: 'a', exportId: '#default', source: 'agent', args: ['1', 2], outcome: { kind: 'return', value: ' 1', argsAfter: ['1', 2] } },
  ]);
  const file = write(root, 'src/vendor/broken.mjs', "throw new Error('nope');\n");
  const result = await runCheck({ ...detectProject(root), ts: null }, 'pad-left-lite', { replacement: file, log: quiet });
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]!.actual.kind, 'unsupported');
});

// --- replacement resolution and loading ----------------------------------------------------------

test('resolveReplacementFiles returns absolute root and subpath files; validates config', () => {
  const root = fixtureCopy();
  const p = { ...detectProject(root), ts: typescript };
  write(root, 'src/vendor/a.ts', CORRECT_TS);
  write(root, 'src/vendor/b.ts', CORRECT_TS);
  writeConfig(root, 'esm-only-lite', { replacement: 'src/vendor/a.ts', subpaths: { '/sub': 'src/vendor/b.ts' } });
  assert.deepEqual(resolveReplacementFiles(p, 'esm-only-lite'), {
    root: join(root, 'src', 'vendor', 'a.ts'), subpaths: { '/sub': join(root, 'src', 'vendor', 'b.ts') },
  });
  assert.equal(resolveReplacement(p, 'esm-only-lite'), join(root, 'src', 'vendor', 'a.ts'));
  // The override replaces the root file only; configured subpaths still apply.
  assert.deepEqual(resolveReplacementFiles(p, 'esm-only-lite', 'src/vendor/b.ts'), {
    root: join(root, 'src', 'vendor', 'b.ts'), subpaths: { '/sub': join(root, 'src', 'vendor', 'b.ts') },
  });

  const invalid = (config: unknown, pattern: RegExp): void => {
    writeConfig(root, 'esm-only-lite', config);
    assert.throws(() => resolveReplacementFiles(p, 'esm-only-lite'), (error: unknown) => error instanceof DepkillError && pattern.test(error.message));
  };
  invalid({ replacement: 'src/vendor/missing.ts' }, /does not exist/);
  invalid({ replacement: 42 }, /"replacement"/);
  invalid({ replacement: 'src/vendor/a.ts', subpaths: { sub: 'src/vendor/b.ts' } }, /subpaths/);
  invalid({ replacement: 'src/vendor/a.ts', subpaths: ['x'] }, /subpaths/);
  write(root, '.depkill/esm-only-lite/config.json', '{ nope');
  assert.throws(() => resolveReplacementFiles(p, 'esm-only-lite'), DepkillError);
  assert.throws(() => resolveReplacementFiles(p, 'esm-only-lite', 'src/vendor/nothing.js'), DepkillError);
});

test('replacement files outside the project, in node_modules or in .depkill are rejected (R29)', () => {
  const root = fixtureCopy();
  const p = { ...detectProject(root), ts: null };
  const ok = write(root, 'src/vendor/ok.js', 'module.exports = 1;\n');
  const outside = write(fixtureCopy(), 'src/vendor/elsewhere.js', 'module.exports = 1;\n');
  const original = write(root, '.depkill/pad-left-lite/original/index.js', 'module.exports = 1;\n');
  const nested = write(root, 'src/node_modules/x/index.js', 'module.exports = 1;\n');
  const rejected = (fn: () => unknown, pattern: RegExp): void => {
    assert.throws(fn, (error: unknown) => error instanceof DepkillError && error.exitCode === 2 && pattern.test(error.message));
  };
  rejected(() => resolveReplacementFiles(p, 'pad-left-lite', outside), /outside the project/);
  rejected(() => resolveReplacementFiles(p, 'pad-left-lite', relative(root, outside)), /outside the project/);
  rejected(() => resolveReplacementFiles(p, 'pad-left-lite', 'node_modules/pad-left-lite/index.js'), /node_modules/);
  rejected(() => resolveReplacementFiles(p, 'pad-left-lite', nested), /node_modules/);
  rejected(() => resolveReplacementFiles(p, 'pad-left-lite', original), /\.depkill/);
  rejected(() => resolveReplacementFiles(p, 'pad-left-lite', join(root, '.DEPKILL', 'pad-left-lite', 'original', 'index.js')), /\.depkill|does not exist/);
  writeConfig(root, 'pad-left-lite', { replacement: '.depkill/pad-left-lite/original/index.js' });
  rejected(() => resolveReplacementFiles(p, 'pad-left-lite'), /\.depkill/);
  writeConfig(root, 'pad-left-lite', { replacement: 'src/vendor/ok.js', subpaths: { '/sub': 'node_modules/esm-only-lite/sub.mjs' } });
  rejected(() => resolveReplacementFiles(p, 'pad-left-lite'), /node_modules/);
  writeConfig(root, 'pad-left-lite', { replacement: 'src/vendor/ok.js' });
  assert.equal(resolveReplacement(p, 'pad-left-lite'), ok);
});

test('loadableReplacement transpiles .ts/.mts to a hashed .mjs and .cts to CommonJS .cjs', async () => {
  const root = fixtureCopy();
  const p = { ...detectProject(root), ts: typescript };
  const ts = write(root, 'src/vendor/pad.ts', CORRECT_TS);
  const out = loadableReplacement(p, ts);
  assert.equal(dirname(out), join(root, '.depkill', '.build'));
  assert.match(out, /[\\/][0-9a-f]{16}\.mjs$/);
  assert.equal(loadableReplacement(p, ts), out, 'same path and source -> same file');
  write(root, 'src/vendor/pad.ts', `${CORRECT_TS}// changed\n`);
  assert.notEqual(loadableReplacement(p, ts), out, 'a changed source gets a new build file');
  assert.match(loadableReplacement(p, write(root, 'src/vendor/pad.mts', CORRECT_TS)), /[\\/][0-9a-f]{16}\.mjs$/);

  const cts = write(root, 'src/vendor/pad.cts', "import { EOL } from 'node:os';\nconst api = { eol: EOL.length };\nexport default api;\n");
  const cjs = loadableReplacement(p, cts);
  assert.match(cjs, /[\\/][0-9a-f]{16}\.cjs$/);
  assert.match(readFileSync(cjs, 'utf8'), /exports\.default\s*=/);

  const bad = write(root, 'src/vendor/bad.ts', 'export default function (\n');
  assert.throws(() => loadableReplacement(p, bad), (error: unknown) => error instanceof DepkillError && /bad\.ts:\d+/.test(error.message));
  const tsx = write(root, 'src/vendor/x.tsx', 'export default 1;\n');
  assert.throws(() => loadableReplacement(p, tsx), DepkillError);
});

// --- R28: replacements are looked up strictly ------------------------------------------------------

test('a .cts replacement exporting a default object does not serve named export ids (strict lookup)', async () => {
  const root = fixtureCopy();
  writeCases(root, 'pad-left-lite', [
    { id: 'a', exportId: '#pad', source: 'agent', args: ['1', 2], outcome: { kind: 'return', value: ' 1', argsAfter: ['1', 2] } },
  ]);
  write(root, 'src/vendor/pad.cts', [
    "const api = { pad(s: string, n: number) { return s.padStart(n); } };",
    'export default api;',
  ].join('\n'));
  const p = { ...detectProject(root), ts: typescript };
  const result = await runCheck(p, 'pad-left-lite', { replacement: join(root, 'src', 'vendor', 'pad.cts'), log: quiet });
  assert.equal(result.passed, 0);
  assert.deepEqual(result.failures.map((f) => f.actual), [{ kind: 'unsupported', reason: 'export not found' }]);
});

test('a .cts `export default function` fails the CJS original\'s #default cases (consumers get { default: fn })', async () => {
  const cts = write(recorded, 'src/vendor/pad-left-esmodule.cts', CORRECT_TS);
  const result = await runCheck(project, 'pad-left-lite', { replacement: cts, log: quiet });
  assert.ok(result.total >= 1);
  assert.equal(result.passed, 0);
  for (const f of result.failures) assert.deepEqual(f.actual, { kind: 'unsupported', reason: 'export is not callable' });
});

test('a plain .cjs module.exports function still serves #default', async () => {
  const cjs = write(recorded, 'src/vendor/pad-left-plain.cjs', "module.exports = function padLeft(s, n, c = ' ') { return String(s).padStart(n, c); };\n");
  const result = await runCheck({ ...project, ts: null }, 'pad-left-lite', { replacement: cjs, log: quiet });
  assert.ok(result.total >= 1);
  assert.deepEqual(result.failures, []);
});

test('a CJS object snapshot (#default, no args) is not matched by an ESM replacement with only named exports', async () => {
  const root = fixtureCopy();
  const dir = write(root, 'node_modules/obj-lite/index.js', "module.exports = { a: 1, b: 'x' };\n");
  write(root, 'node_modules/obj-lite/package.json', JSON.stringify({ name: 'obj-lite', version: '1.0.0', main: 'index.js' }));
  const [original] = await runCases({ kind: 'package', name: 'obj-lite', resolveFrom: root },
    [{ id: 'snap', exportId: '#default', source: 'callsite', args: [] }], { cwd: root });
  assert.deepEqual(original!.outcome, { kind: 'return', value: { a: 1, b: 'x' }, argsAfter: [] }, dir);
  writeCases(root, 'obj-lite', [original!]);
  const esm = write(root, 'src/vendor/obj.mjs', "export const a = 1;\nexport const b = 'x';\n");
  const result = await runCheck({ ...detectProject(root), ts: null }, 'obj-lite', { replacement: esm, log: quiet });
  assert.deepEqual(result.failures.map((f) => f.actual), [{ kind: 'unsupported', reason: 'export not found' }]);
});

test('no recorded cases is a DepkillError pointing at record', async () => {
  const root = fixtureCopy();
  await assert.rejects(runCheck({ ...detectProject(root), ts: null }, 'pad-left-lite', {}),
    (error: unknown) => error instanceof DepkillError && /depkill record pad-left-lite/.test(error.message));
});

// --- rendering --------------------------------------------------------------------------------------

test('renderCheck prints the summary and up to 10 truncated failures', () => {
  const long = 'x'.repeat(500);
  const failures = Array.from({ length: 12 }, (_, i) => ({
    caseId: `c${i}`, exportId: '#default', source: 'generated' as const,
    expected: { kind: 'return' as const, value: long, argsAfter: [] }, actual: { kind: 'nondeterministic' as const },
  }));
  const text = renderCheck({ pkg: 'p', total: 14, passed: 2, skipped: 1, failures }, { color: false });
  assert.match(text, /2\/14 cases match/);
  assert.match(text, /1 skipped/);
  assert.equal(text.match(/#default \(generated\)/g)?.length, 10);
  assert.match(text, /and 2 more/);
  for (const line of text.split('\n')) assert.ok(line.length < 240, line);
  assert.ok(!text.includes('\u001b['));
  assert.match(renderCheck({ pkg: 'p', total: 3, passed: 3, skipped: 0, failures: [] }, { color: false }), /✓ 3\/3 cases match/);
});

test('renderCheck never shows ✓ when nothing was compared (R30)', () => {
  const text = renderCheck({ pkg: 'p', total: 0, passed: 0, skipped: 4, failures: [] }, { color: false });
  assert.match(text, /No comparable cases — nothing was proven/);
  assert.ok(!text.includes('✓'), text);
  assert.match(text, /4 skipped/);
});

// --- CLI -------------------------------------------------------------------------------------------

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  const capture = (sink: string[], original: typeof process.stdout.write) => ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    if (typeof chunk !== 'string') return (original as (...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
    sink.push(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture(out, origOut);
  process.stderr.write = capture(err, origErr);
  try {
    const code = await main(argv);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test('check command: exit codes, --json and human output', async () => {
  const root = fixtureCopy();
  writeCases(root, 'pad-left-lite', [
    { id: 'a', exportId: '#default', source: 'callsite', args: ['5', 3, '0'], outcome: { kind: 'return', value: '005', argsAfter: ['5', 3, '0'] } },
  ]);
  write(root, 'src/vendor/good.js', "module.exports = (s, n, c = ' ') => String(s).padStart(n, c);\n");
  write(root, 'src/vendor/bad.js', 'module.exports = (s, n) => String(s).padStart(n);\n');

  const good = await run(['check', 'pad-left-lite', '--replacement', join(root, 'src', 'vendor', 'good.js'), '--cwd', root, '--json']);
  assert.equal(good.code, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout), { pkg: 'pad-left-lite', total: 1, passed: 1, skipped: 0, failures: [] });

  writeConfig(root, 'pad-left-lite', { replacement: 'src/vendor/bad.js' });
  const bad = await run(['check', 'pad-left-lite', '--cwd', root]);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /0\/1 cases match/);
  assert.match(bad.stdout, /#default \(callsite\)/);
  assert.match(bad.stdout, /"005"/);

  assert.equal((await run(['check', '--cwd', root])).code, 2);
  assert.equal((await run(['check', 'pad-left-lite', '--replacement', '--cwd', root])).code, 2);
  assert.equal((await run(['check', 'pad-left-lite', '--bogus', '--cwd', root])).code, 2);
  assert.equal((await run(['check', 'is-odd-lite', '--cwd', root])).code, 2);
  assert.ok(existsSync(join(root, '.depkill', 'pad-left-lite', 'check.json')));

  // A relative --replacement resolves from --cwd (here a subdirectory of the project), not the process cwd.
  const relativeGood = await run(['check', 'pad-left-lite', '--replacement', join('vendor', 'good.js'), '--cwd', join(root, 'src'), '--json']);
  assert.equal(relativeGood.code, 0, relativeGood.stderr);
  assert.equal((JSON.parse(relativeGood.stdout) as CheckResult).passed, 1);
});

test('check command: no comparable cases exits 1 (R30)', async () => {
  const root = fixtureCopy();
  writeCases(root, 'pad-left-lite', [
    { id: 'a', exportId: '#default', source: 'callsite', args: [], outcome: { kind: 'unsupported', reason: 'timeout' } },
  ]);
  write(root, 'src/vendor/good.js', "module.exports = (s, n, c = ' ') => String(s).padStart(n, c);\n");
  writeConfig(root, 'pad-left-lite', { replacement: 'src/vendor/good.js' });
  const human = await run(['check', 'pad-left-lite', '--cwd', root]);
  assert.equal(human.code, 1);
  assert.match(human.stdout, /No comparable cases — nothing was proven/);
  assert.ok(!human.stdout.includes('✓'));
  const json = await run(['check', 'pad-left-lite', '--cwd', root, '--json']);
  assert.equal(json.code, 1);
  assert.deepEqual(JSON.parse(json.stdout), { pkg: 'pad-left-lite', total: 0, passed: 0, skipped: 1, failures: [] });
});

test('C2: a descriptor-dropping merge-descriptors replacement fails check; a descriptor-preserving one passes', async () => {
  const root = fixtureCopy();
  write(root, 'node_modules/merge-lite/package.json', JSON.stringify({ name: 'merge-lite', version: '1.0.0', main: 'index.js' }));
  write(root, 'node_modules/merge-lite/index.js', [
    "'use strict';",
    'module.exports = function merge(dest, src, redefine = true) {',
    '  for (const name of Object.getOwnPropertyNames(src)) {',
    '    if (!redefine && Object.hasOwn(dest, name)) continue;',
    '    Object.defineProperty(dest, name, Object.getOwnPropertyDescriptor(src, name));',
    '  }',
    '  return dest;',
    '};',
    '',
  ].join('\n'));
  write(root, 'src/index.js', "const merge = require('merge-lite');\nmerge({}, { a: 1 });\n");
  write(root, '.depkill/merge-lite/inputs.mjs', [
    'const src = {};',
    "Object.defineProperty(src, 'hidden', { value: 7, enumerable: false, writable: false, configurable: false });",
    "Object.defineProperty(src, 'computed', { enumerable: true, configurable: true, get() { return 12; } });",
    'const np = Object.create(null);',
    'np.raw = 3;',
    'export default {',
    "  '#default': [[{}, src], [Object.create(null), np]],",
    '};',
    '',
  ].join('\n'));
  write(root, 'package.json', JSON.stringify({
    ...readJson<Record<string, unknown>>(join(root, 'package.json')),
    dependencies: { 'merge-lite': '1.0.0' },
  }, null, 2));

  const p = { ...detectProject(root), ts: null };
  await runRecord(p, 'merge-lite', { maxGenerated: 0, log: quiet });

  // A naive Object.assign replacement drops non-enumerable props, read-only flags, and getters -> MUST FAIL.
  const bad = write(root, 'src/vendor/merge-bad.js', 'module.exports = (dest, src) => Object.assign(dest, src);\n');
  const badResult = await runCheck(p, 'merge-lite', { replacement: bad, log: quiet });
  assert.ok(badResult.failures.length >= 1, 'descriptor-dropping replacement must fail check');

  // A descriptor-preserving replacement -> MUST PASS.
  const good = write(root, 'src/vendor/merge-good.js', [
    'module.exports = function merge(dest, src, redefine = true) {',
    '  for (const key of Object.getOwnPropertyNames(src)) {',
    '    if (!redefine && Object.hasOwn(dest, key)) continue;',
    '    Object.defineProperty(dest, key, Object.getOwnPropertyDescriptor(src, key));',
    '  }',
    '  return dest;',
    '};',
    '',
  ].join('\n'));
  const goodResult = await runCheck(p, 'merge-lite', { replacement: good, log: quiet });
  assert.deepEqual(goodResult.failures, []);
  assert.equal(goodResult.passed, 2);
});
