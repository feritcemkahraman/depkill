import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { detectProject } from '../src/project.js';
import { runRecord, snapshotOriginal } from '../src/record.js';
import { DepkillError, type Case, type ProjectInfo, type TsModule } from '../src/types.js';
import { readJson } from '../src/util/fs.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const typescript = createRequire(import.meta.url)('typescript') as TsModule;
const temps: string[] = [];
let copy: string;
let project: ProjectInfo;
const quiet = (): void => {};

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-')));
  temps.push(dir);
  return dir;
}

function fixtureCopy(): string {
  const dir = tempDir();
  cpSync(fixture, dir, { recursive: true });
  return dir;
}

function readCases(root: string, pkg: string): Case[] {
  return readFileSync(join(root, '.depkill', pkg, 'cases.jsonl'), 'utf8')
    .split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Case);
}

before(() => {
  copy = fixtureCopy();
  project = { ...detectProject(copy), ts: typescript };
});

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

test('runRecord writes cases, meta, baseline and the original snapshot', async () => {
  const result = await runRecord(project, 'pad-left-lite', { maxGenerated: 50, log: quiet });
  const dir = join(copy, '.depkill', 'pad-left-lite');

  assert.ok(existsSync(join(dir, 'cases.jsonl')));
  assert.ok(result.summary.callsite >= 1);
  assert.ok(result.summary.generated >= 1);
  assert.equal(result.summary.agent, 0);
  assert.ok(existsSync(join(copy, '.depkill', 'baseline', 'package.json')));
  assert.ok(existsSync(join(copy, '.depkill', 'baseline', 'package-lock.json')));
  assert.equal(
    readFileSync(join(copy, '.depkill', '.gitignore'), 'utf8').replace(/\r\n/g, '\n'),
    '*/original/\n*/runtime/\n.build/\n*/check.json\n',
  );
  assert.ok(existsSync(join(dir, 'original', 'index.js')));
  assert.ok(existsSync(join(dir, 'original', 'package.json')));
  assert.ok(!existsSync(join(dir, 'original', 'index.d.ts')), 'only JS files and package.json are copied');

  const stored = readCases(copy, 'pad-left-lite');
  assert.deepEqual(stored, result.cases);
  const callsite = stored.find((c) => c.source === 'callsite');
  assert.deepEqual(callsite?.args, ['5', 3, '0']);
  assert.deepEqual(callsite?.outcome, { kind: 'return', value: '005', argsAfter: ['5', 3, '0'] });

  const meta = readJson<Record<string, unknown>>(join(dir, 'meta.json'));
  assert.equal(meta.pkg, 'pad-left-lite');
  assert.equal(meta.version, '1.0.0');
  assert.deepEqual(meta.exportIds, ['#default']);
  assert.equal(meta.originalTruncated, false);
  // R43: a runnable snapshot of the original (and its closure) for the gate's holdout.
  assert.equal(meta.holdoutAvailable, true);
  assert.equal(meta.holdoutReason, undefined);
  assert.deepEqual(readJson(join(dir, 'runtime', 'package.json')), { name: 'depkill-holdout', private: true });
  assert.ok(existsSync(join(dir, 'runtime', 'node_modules', 'pad-left-lite', 'index.js')));
  assert.ok(existsSync(join(dir, 'runtime', 'node_modules', 'pad-left-lite', 'index.d.ts')), 'the whole package is copied');
  assert.deepEqual(meta.sources, result.summary);
  assert.ok(!Number.isNaN(Date.parse(String(meta.recordedAt))));
});

test('runRecord rejects packages that are not direct dependencies', async () => {
  await assert.rejects(
    runRecord(project, 'not-a-dep', { maxGenerated: 50, log: quiet }),
    (error: unknown) => error instanceof DepkillError && error.exitCode === 2,
  );
  await assert.rejects(
    runRecord(project, 'is-number-lite', { maxGenerated: 50, log: quiet }),
    (error: unknown) => error instanceof DepkillError && /direct dependency/.test(error.message),
  );
});

test('the baseline is never overwritten', async () => {
  const baseline = join(copy, '.depkill', 'baseline', 'package.json');
  if (!existsSync(baseline)) await runRecord(project, 'pad-left-lite', { maxGenerated: 1, log: quiet });
  writeFileSync(baseline, '{"marker":true}\n');
  await runRecord(project, 'is-odd-lite', { maxGenerated: 5, log: quiet });
  assert.equal(readFileSync(baseline, 'utf8'), '{"marker":true}\n');
});

test('runRecord on an ESM-only package records unsupported and nondeterministic exports', async () => {
  const root = fixtureCopy();
  writeFileSync(join(root, 'src', 'more.mjs'), [
    "import { hang, never, rand, slug } from 'esm-only-lite';",
    'rand();',
    'never();',
    'export { hang };',
  ].join('\n'));
  const lines: string[] = [];
  const result = await runRecord({ ...detectProject(root), ts: typescript }, 'esm-only-lite', {
    maxGenerated: 5, caseTimeoutMs: 300, log: (text) => lines.push(text),
  });
  const kinds = new Map(result.cases.map((c) => [c.exportId, c.outcome.kind]));
  assert.equal(kinds.get('#rand'), 'nondeterministic');
  assert.equal(kinds.get('#never'), 'unsupported');
  assert.equal(kinds.get('#slug'), 'return');
  assert.ok(result.unsupported >= 2);
  const out = lines.join('');
  assert.match(out, /nondeterministic/);
  assert.match(out, /timeout/);
  assert.match(out, /Next: write your replacement, then depkill check esm-only-lite/);
  assert.match(out, /\/sub#default/, 'functions without any input are called out');
});

test('runRecord calls a transpiled-CJS default export and generates inputs from its types', async () => {
  const root = fixtureCopy();
  const dir = join(root, 'node_modules', 'esmodule-cjs-lite');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'esmodule-cjs-lite', version: '2.0.0', main: 'index.js', types: 'index.d.ts' }));
  writeFileSync(join(dir, 'index.js'), [
    "'use strict';",
    "Object.defineProperty(exports, '__esModule', { value: true });",
    "exports.default = function shout(s) { return String(s).toUpperCase() + '!'; };",
  ].join('\n'));
  writeFileSync(join(dir, 'index.d.ts'), 'export default function shout(s: string): string;\n');
  const manifest = readJson<{ dependencies: Record<string, string> }>(join(root, 'package.json'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...manifest, dependencies: { ...manifest.dependencies, 'esmodule-cjs-lite': '^2.0.0' } }));
  writeFileSync(join(root, 'src', 'shout.ts'), "import shout from 'esmodule-cjs-lite';\nshout('hey');\n");

  const result = await runRecord({ ...detectProject(root), ts: typescript }, 'esmodule-cjs-lite', { maxGenerated: 5, log: quiet });
  const callsite = result.cases.find((c) => c.source === 'callsite');
  assert.deepEqual(callsite?.outcome, { kind: 'return', value: 'HEY!', argsAfter: ['hey'] });
  const generated = result.cases.filter((c) => c.source === 'generated');
  assert.equal(generated.length, 5);
  assert.ok(generated.every((c) => c.args.length === 1 && c.outcome.kind === 'return'));
});

test('an agent input with a function argument is recorded as unsupported', async () => {
  const root = fixtureCopy();
  mkdirSync(join(root, '.depkill', 'pad-left-lite'), { recursive: true });
  writeFileSync(join(root, '.depkill', 'pad-left-lite', 'inputs.mjs'), "export default { '#default': [[() => 'x', 2], ['a', 2]] };\n");
  const result = await runRecord({ ...detectProject(root), ts: null }, 'pad-left-lite', { maxGenerated: 0, log: quiet });
  assert.deepEqual(result.cases.map((c) => c.outcome), [
    { kind: 'unsupported', reason: 'takes a function argument' },
    { kind: 'return', value: ' a', argsAfter: ['a', 2] },
  ]);
  assert.equal(result.unsupported, 1);
});

test('record warns when most cases of an export cannot be compared', async () => {
  const root = fixtureCopy();
  mkdirSync(join(root, '.depkill', 'pad-left-lite'), { recursive: true });
  writeFileSync(join(root, '.depkill', 'pad-left-lite', 'inputs.mjs'),
    "export default { '#default': [[() => 'x', 2], [() => 'y', 3], ['a', 2]] };\n");
  const lines: string[] = [];
  await runRecord({ ...detectProject(root), ts: null }, 'pad-left-lite', { maxGenerated: 0, log: (text) => lines.push(text) });
  assert.match(lines.join(''), /Warning: 2 of 3 #default cases cannot be compared/);

  writeFileSync(join(root, '.depkill', 'pad-left-lite', 'inputs.mjs'), "export default { '#default': [[() => 'x', 2], ['a', 2]] };\n");
  lines.length = 0;
  await runRecord({ ...detectProject(root), ts: null }, 'pad-left-lite', { maxGenerated: 0, log: (text) => lines.push(text) });
  assert.doesNotMatch(lines.join(''), /Warning/);
});

test('without TypeScript only agent inputs are recorded, with a note', async () => {
  const root = fixtureCopy();
  mkdirSync(join(root, '.depkill', 'pad-left-lite'), { recursive: true });
  writeFileSync(join(root, '.depkill', 'pad-left-lite', 'inputs.mjs'), "export default { '#default': [['ab', 4, '.']] };\n");
  const lines: string[] = [];
  const result = await runRecord({ ...detectProject(root), ts: null }, 'pad-left-lite', { maxGenerated: 50, log: (text) => lines.push(text) });
  assert.deepEqual(result.summary, { callsite: 0, agent: 1, generated: 0 });
  assert.deepEqual(result.cases[0]!.outcome, { kind: 'return', value: '..ab', argsAfter: ['ab', 4, '.'] });
  assert.match(lines.join(''), /typescript/i);
});

test('a package with no recordable inputs is a usage error', async () => {
  const root = fixtureCopy();
  await assert.rejects(
    runRecord({ ...detectProject(root), ts: null }, 'pad-left-lite', { maxGenerated: 50, log: quiet }),
    (error: unknown) => error instanceof DepkillError && error.exitCode === 2 && /inputs\.mjs/.test(error.message),
  );
});

test('the no-inputs error names the export ids the project uses', async () => {
  const root = fixtureCopy();
  await assert.rejects(
    runRecord({ ...detectProject(root), ts: null }, 'esm-only-lite', { maxGenerated: 50, log: quiet }),
    (error: unknown) => error instanceof DepkillError
      && error.message.includes('"#slug": [')
      && error.message.includes('/sub#default')
      && !error.message.includes('"#default"'),
  );
});

test('snapshotOriginal copies JS and package.json, skips node_modules, stops at the limit', () => {
  const src = tempDir();
  const dest = join(tempDir(), 'original');
  mkdirSync(join(src, 'lib'), { recursive: true });
  mkdirSync(join(src, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(src, 'package.json'), '{}');
  writeFileSync(join(src, 'a.js'), 'a'.repeat(10));
  writeFileSync(join(src, 'b.cjs'), 'b'.repeat(10));
  writeFileSync(join(src, 'README.md'), 'readme');
  writeFileSync(join(src, 'lib', 'c.mjs'), 'c'.repeat(10));
  writeFileSync(join(src, 'node_modules', 'dep', 'index.js'), 'x');

  assert.deepEqual(snapshotOriginal(src, dest, 1000), { truncated: false });
  assert.ok(existsSync(join(dest, 'package.json')));
  assert.ok(existsSync(join(dest, 'a.js')));
  assert.ok(existsSync(join(dest, 'b.cjs')));
  assert.ok(existsSync(join(dest, 'lib', 'c.mjs')));
  assert.ok(!existsSync(join(dest, 'README.md')));
  assert.ok(!existsSync(join(dest, 'node_modules')));

  const small = join(tempDir(), 'original');
  assert.deepEqual(snapshotOriginal(src, small, 15), { truncated: true });
  assert.ok(existsSync(join(small, 'a.js')));
  assert.ok(!existsSync(join(small, 'lib', 'c.mjs')));
});

// --- CLI ---------------------------------------------------------------------------------------

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  // The CLI writes strings; binary chunks are node:test's own child-process protocol and must pass through.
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

test('record command: argument validation', async () => {
  assert.equal((await run(['record', '--cwd', copy])).code, 2);
  assert.equal((await run(['record', 'pad-left-lite', '--max-generated', 'abc', '--cwd', copy])).code, 2);
  assert.equal((await run(['record', 'pad-left-lite', '--max-generated', '-1', '--cwd', copy])).code, 2);
  assert.equal((await run(['record', 'a', 'b', '--cwd', copy])).code, 2);
  assert.equal((await run(['record', 'pad-left-lite', '--bogus', '--cwd', copy])).code, 2);
});

test('record command: --json prints a summary object', async () => {
  const root = fixtureCopy();
  mkdirSync(join(root, '.depkill', 'pad-left-lite'), { recursive: true });
  writeFileSync(join(root, '.depkill', 'pad-left-lite', 'inputs.mjs'), "export default { '#default': [['1', 2]] };\n");
  const { code, stdout, stderr } = await run(['record', 'pad-left-lite', '--max-generated=3', '--cwd', root, '--json']);
  assert.equal(code, 0, stderr);
  const parsed = JSON.parse(stdout) as { pkg: string; total: number; summary: Record<string, number> };
  assert.equal(parsed.pkg, 'pad-left-lite');
  assert.ok(parsed.total >= 1);
  assert.equal(parsed.summary.agent, 1);
});

test('record --from-tests captures runtime non-literal arguments from test execution', async () => {
  const root = fixtureCopy();
  writeFileSync(join(root, 'run-test.cjs'), [
    "const padLeft = require('pad-left-lite');",
    "const dynamic = ['dyn', 1].join('-');",
    "const width = 4 + 3;",
    "if (padLeft(dynamic, width, '.') !== '..dyn-1') throw new Error('unexpected');",
    '',
  ].join('\n'));
  const lines: string[] = [];
  const result = await runRecord({ ...detectProject(root), ts: typescript }, 'pad-left-lite', {
    maxGenerated: 0,
    fromTests: true,
    testCmd: 'node run-test.cjs',
    log: (text) => lines.push(text),
  });
  assert.match(lines.join(''), /Captured 1 real call-site inputs from tests/);
  assert.ok(result.cases.some((c) => c.source === 'callsite' && JSON.stringify(c.args) === JSON.stringify(['dyn-1', 7, '.'])));
  assert.equal((await run(['record', 'pad-left-lite', '--test-cmd', 'node run-test.cjs', '--cwd', root])).code, 2);
});
