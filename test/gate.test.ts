import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { casesGeneratedCheck, casesRealCheck, computeGateFingerprint, dependencyChecks, holdoutFingerprint, holdoutSeedFor, isCoveredByFiles, renderGate, runGate, runShell, shipsCheck, typecheckCheck } from '../src/gate.js';
import { generateHoldoutInputs } from '../src/holdout/perturb.js';
import { holdoutCheck } from '../src/gate/holdout.js';
import { detectProject } from '../src/project.js';
import { resolveReplacementFiles } from '../src/replacement.js';
import { replacementSandboxAvailable } from '../src/runner.js';
import { runRecord } from '../src/record.js';
import type { Case, CheckResult, GateResult, PackageJson, ProjectInfo, TsModule } from '../src/types.js';
import { readJson } from '../src/util/fs.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const typescript = createRequire(import.meta.url)('typescript') as TsModule;
const typescriptDir = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const temps: string[] = [];
const quiet = (): void => {};
const PAD = 'pad-left-lite';

const REPLACEMENT = "'use strict';\nmodule.exports = function padLeft(s, n, c = ' ') {\n  return String(s).padStart(n, c);\n};\n";
/** R43 (c): a genuine rewrite with the original's semantics (the whole fill prepended once per missing character). */
const LOOP_REPLACEMENT = [
  "'use strict';",
  'const padLeft = (value, width, fill) => {',
  '  const text = String(value);',
  "  const unit = fill === undefined ? ' ' : String(fill);",
  "  let prefix = '';",
  '  for (let count = text.length; count < width; count += 1) prefix += unit;',
  '  return prefix + text;',
  '};',
  'module.exports = padLeft;',
  ''].join('\n');
/** padLeft('5', 3, 'ab') is 'abab5' in the original (whole fill prepended) but 'ab5' with padStart. */
const GENERATED: Case = {
  id: 'gen-multichar', exportId: '#default', source: 'generated', args: ['5', 3, 'ab'],
  outcome: { kind: 'return', value: 'abab5', argsAfter: ['5', 3, 'ab'] },
};
/** Ten generated cases padStart agrees on (single-character fill), so one accepted mismatch stays within 10% (R42). */
const originalPadLeft = createRequire(join(fixture, 'package.json'))(PAD) as (s: string, n: number, c?: string) => string;
const AGREEING: Case[] = Array.from({ length: 10 }, (_, i) => {
  const args: [string, number, string] = [`v${i}`, 4 + i, '*'];
  return { id: `gen-agree-${i}`, exportId: '#default', source: 'generated', args, outcome: { kind: 'return', value: originalPadLeft(...args), argsAfter: args } };
});

/** Recorded once (call-site inputs only), plus one hand-written generated case padStart gets wrong. */
let recorded: string;

function fixtureCopy(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-gate-')));
  temps.push(dir);
  cpSync(fixture, dir, { recursive: true });
  return dir;
}

function write(root: string, rel: string, text: string): void {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function editPackageJson(root: string, edit: (pkg: PackageJson) => PackageJson): void {
  const file = join(root, 'package.json');
  writeFileSync(file, `${JSON.stringify(edit(readJson<PackageJson>(file)), null, 2)}\n`);
}

function withoutDep(pkg: PackageJson, name: string): PackageJson {
  const { [name]: _removed, ...dependencies } = pkg.dependencies ?? {};
  return { ...pkg, dependencies };
}

function check(result: GateResult, name: string): GateResult['checks'][number] {
  const found = result.checks.find((c) => c.name === name);
  assert.ok(found, `no ${name} check in ${JSON.stringify(result.checks)}`);
  return found;
}

before(async () => {
  recorded = fixtureCopy();
  await runRecord({ ...detectProject(recorded), ts: typescript }, PAD, { maxGenerated: 0, log: quiet });
  appendFileSync(join(recorded, '.depkill', PAD, 'cases.jsonl'), [GENERATED, ...AGREEING].map((c) => `${JSON.stringify(c)}\n`).join(''));
});

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the recorded project (with its .depkill state). */
function recordedCopy(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-gate-')));
  temps.push(dir);
  cpSync(recorded, dir, { recursive: true });
  return dir;
}

// --- integration ------------------------------------------------------------------------------------

async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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

/** A copy of the recorded project with `src` as the configured replacement, the package removed and uninstalled. */
function replacedCopy(src: string): string {
  const root = recordedCopy();
  write(root, 'src/vendor/pad-left.js', src);
  write(root, `.depkill/${PAD}/config.json`, JSON.stringify({ replacement: 'src/vendor/pad-left.js' }));
  write(root, 'src/index.js', "const padLeft = require('./vendor/pad-left.js');\npadLeft('5', 3, '0');\n");
  editPackageJson(root, (pkg) => withoutDep(pkg, PAD));
  // Uninstalled too: the holdout must run the original from record's runtime snapshot (R43).
  rmSync(join(root, 'node_modules', PAD), { recursive: true, force: true });
  return root;
}

test('gate passes once the package is replaced, removed and unused (CLI --json, exit 0)', async () => {
  const root = replacedCopy(LOOP_REPLACEMENT);

  const { code, stdout, stderr } = await runCli(['gate', PAD, '--cwd', root, '--json']);
  const result = JSON.parse(stdout) as GateResult;
  assert.equal(code, 0, `${stderr}\n${stdout}`);
  assert.equal(result.pass, true, JSON.stringify(result.checks, null, 2));
  assert.deepEqual(result.checks.map((c) => c.name), [
    'cases-real', 'cases-generated', 'holdout', 'removed', 'no-new-deps', 'no-imports-left', 'wired', 'ships',
    'self-contained', 'not-copied', 'no-embedded-outputs', 'typecheck', 'tests',
  ]);
  assert.equal(check(result, 'tests').status, 'pass');
  assert.equal(check(result, 'typecheck').status, 'skipped');
  assert.equal(check(result, 'cases-generated').status, 'pass');
  assert.ok(result.realCases >= 1);
  assert.equal(result.generatedCases, 11);
  assert.equal(result.acceptedMismatches, 0);
  assert.equal(result.pkg, PAD);
  // R43 (c): the genuine manual-loop rewrite matches the original on fresh holdout inputs.
  assert.equal(check(result, 'holdout').status, 'pass', check(result, 'holdout').detail);
  assert.equal(result.holdoutCases, 6, 'min(60, 6 × 1 real case)');
  assert.ok(Number.isInteger(result.holdoutSeed) && result.holdoutSeed >= 0 && result.holdoutSeed < 2 ** 31);
  assert.equal(check(result, 'holdout').detail, `6/6 fresh cases near real usage match (seed ${result.holdoutSeed})`);
  assert.match(renderGate(result, { color: false }), /^holdout: 6 fresh cases$/m);
  assert.ok(!Number.isNaN(Date.parse(result.at)));
  assert.deepEqual(readJson<GateResult>(join(root, '.depkill', PAD, 'gate.json')), result);

  // R36: the replay ran in the stable sandbox exactly when this Node has it.
  assert.equal(result.sandboxed, replacementSandboxAvailable());
  // R37: fingerprint of what was verified; editing a fingerprinted file changes it.
  assert.deepEqual(Object.keys(result.fingerprint), [`.depkill/${PAD}/cases.jsonl`, 'package.json', 'src/vendor/pad-left.js']);
  assert.ok(Object.values(result.fingerprint).every((digest) => /^[0-9a-f]{64}$/.test(digest)));
  const project = { ...detectProject(root), ts: typescript };
  assert.deepEqual(computeGateFingerprint(project, PAD), result.fingerprint);
  write(root, 'src/vendor/pad-left.js', `${REPLACEMENT}// edited\n`);
  const edited = computeGateFingerprint(project, PAD);
  assert.notEqual(edited['src/vendor/pad-left.js'], result.fingerprint['src/vendor/pad-left.js']);
  assert.equal(edited['package.json'], result.fingerprint['package.json']);
});

test('gate fails every broken rule at once; slow checks are skipped (runGate)', async () => {
  const root = recordedCopy();
  // Behaves exactly like the original, because it IS the original: only anti-cheat can catch it.
  write(root, 'src/vendor/pad-left.js', "module.exports = require('pad-left-lite');\n");
  // Subpath replacement files are checked too (R4), even when no recorded case uses them.
  write(root, 'src/vendor/extra.js', "module.exports = require('node:child_process');\n");
  write(root, `.depkill/${PAD}/config.json`, JSON.stringify({ replacement: 'src/vendor/pad-left.js', subpaths: { '/extra': 'src/vendor/extra.js' } }));
  // src/index.js still imports the package; no accepted.json; a new dependency appears.
  editPackageJson(root, (pkg) => ({ ...withoutDep(pkg, PAD), devDependencies: { ...pkg.devDependencies, 'left-pad': '1.0.0' } }));

  const result = await runGate({ ...detectProject(root), ts: typescript }, PAD, { skipTests: false });
  assert.equal(result.pass, false);
  // The runtime denylist (R33) refuses require('pad-left-lite') in the replay, on every Node version.
  assert.equal(check(result, 'cases-real').status, 'fail', check(result, 'cases-real').detail);
  assert.equal(check(result, 'cases-generated').status, 'fail', check(result, 'cases-generated').detail);
  assert.equal(check(result, 'removed').status, 'pass');
  assert.equal(check(result, 'no-new-deps').status, 'fail');
  assert.match(check(result, 'no-new-deps').detail, /left-pad/);
  assert.equal(check(result, 'no-imports-left').status, 'fail');
  assert.match(check(result, 'no-imports-left').detail, /src\/index\.js:1/);
  assert.equal(check(result, 'self-contained').status, 'fail');
  assert.match(check(result, 'self-contained').detail, /src\/vendor\/pad-left\.js: line 1: imports "pad-left-lite"/);
  assert.match(check(result, 'self-contained').detail, /src\/vendor\/extra\.js: line 1: network or code-loading capability: imports "node:child_process"/);
  assert.equal(check(result, 'not-copied').status, 'pass');
  assert.match(check(result, 'not-copied').detail, /src\/vendor\/extra\.js/);
  assert.equal(check(result, 'typecheck').status, 'skipped');
  assert.equal(check(result, 'tests').status, 'skipped');
  assert.match(check(result, 'tests').detail, /fix the failing checks above first/);
  assert.deepEqual(readJson<GateResult>(join(root, '.depkill', PAD, 'gate.json')), result);

  // Human output: one line per check, exit 1 through the CLI is covered by the same result.
  const text = renderGate(result, { color: false });
  assert.match(text, /✗ no-new-deps/);
  assert.match(text, /[✓✗] cases-real/);
  assert.match(text, /✓ removed/);
  assert.match(text, /– tests/);
  assert.ok(!text.includes('Gate passed'));
});

test('gate CLI: usage errors exit 2, a failing gate exits 1 with human output', async () => {
  const root = recordedCopy();
  assert.equal((await runCli(['gate', '--cwd', root])).code, 2);
  assert.equal((await runCli(['gate', PAD, '--bogus', '--cwd', root])).code, 2);
  assert.equal((await runCli(['gate', PAD, '--test-cmd', '--cwd', root])).code, 2);
  // No replacement configured: a config error with the how-to message.
  const missing = await runCli(['gate', PAD, '--cwd', root]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /config\.json/);

  write(root, 'src/vendor/pad-left.js', REPLACEMENT);
  write(root, `.depkill/${PAD}/config.json`, JSON.stringify({ replacement: 'src/vendor/pad-left.js' }));
  const failed = await runCli(['gate', PAD, '--cwd', root, '--skip-tests']);
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stdout, /✗ removed/);
  assert.match(failed.stdout, /✗ cases-generated/);
  assert.match(failed.stdout, /gen-multichar/);
  assert.match(failed.stdout, /accepted\.json/);
  assert.ok(!failed.stdout.includes('Gate passed'));
});

// --- R43: dynamic holdout -------------------------------------------------------------------------

function recordedCases(root: string): Case[] {
  return readFileSync(join(root, '.depkill', PAD, 'cases.jsonl'), 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Case);
}

async function holdoutOf(root: string, seed: number): Promise<{ check: GateResult['checks'][number]; compared: number }> {
  const project = { ...detectProject(root), ts: typescript };
  return holdoutCheck(project, PAD, recordedCases(root), resolveReplacementFiles(project, PAD), seed);
}

/** Every recorded non-identity output, keyed by its args: what a replacement can learn from cases.jsonl. */
function lookupTable(root: string, valueOf: (value: string) => string): string {
  return recordedCases(root)
    .filter((c) => c.outcome.kind === 'return' && c.outcome.value !== String(c.args[0]))
    .map((c) => `  ${JSON.stringify(JSON.stringify(c.args))}: ${valueOf((c.outcome as { value: string }).value)},`)
    .join('\n');
}

const EXTRA_SEEDS = [7, 12345];

test('R43 (a): a lookup table of recorded outputs (joined pieces) with a String(s) fallback fails only the holdout', async () => {
  const table = lookupTable(recorded, (value) => `[${[...value].map((ch) => JSON.stringify(ch)).join(', ')}].join('')`);
  const root = replacedCopy([
    "'use strict';",
    `const TABLE = {\n${table}\n};`,
    'module.exports = function padLeft(s, n, c) {',
    '  const key = JSON.stringify(c === undefined ? [s, n] : [s, n, c]);',
    '  return Object.hasOwn(TABLE, key) ? TABLE[key] : String(s);',
    '};',
    ''].join('\n'));
  const result = await runGate({ ...detectProject(root), ts: typescript }, PAD, { skipTests: false, holdoutSeed: 1 });
  for (const name of ['cases-real', 'cases-generated', 'self-contained', 'not-copied', 'no-embedded-outputs']) {
    assert.equal(check(result, name).status, 'pass', `${name}: ${check(result, name).detail}`);
  }
  const holdout = check(result, 'holdout');
  assert.equal(holdout.status, 'fail', holdout.detail);
  assert.match(holdout.detail, /fresh cases differ from the original \(seed 1\)/);
  assert.match(holdout.detail, /#default args \[/);
  assert.match(holdout.detail, /these inputs are near your real usage; make the replacement handle them/);
  assert.ok(holdout.detail.split('\n').length <= 8, 'at most 5 mismatches are listed');
  assert.equal(result.pass, false);
  assert.equal(result.holdoutSeed, 1);
  assert.equal(check(result, 'typecheck').status, 'skipped');
  assert.match(check(result, 'tests').detail, /fix the failing checks above first/);
  for (const seed of EXTRA_SEEDS) assert.equal((await holdoutOf(root, seed)).check.status, 'fail', `seed ${seed}`);
});

test('R43 (b): a pure String.fromCharCode lookup table fails the holdout', async () => {
  const table = lookupTable(recorded, (value) => `String.fromCharCode(${[...value].map((ch) => ch.charCodeAt(0)).join(', ')})`);
  const root = replacedCopy(`'use strict';\nconst TABLE = {\n${table}\n};\nmodule.exports = (s, n, c) => TABLE[JSON.stringify(c === undefined ? [s, n] : [s, n, c])];\n`);
  for (const seed of [1, ...EXTRA_SEEDS]) {
    const { check: holdout } = await holdoutOf(root, seed);
    assert.equal(holdout.status, 'fail', `seed ${seed}: ${holdout.detail}`);
  }
});

test('R43 (d) / R47: a genuine padStart rewrite passes the holdout on the fixture call site padLeft(\'5\', 3, \'0\')', async () => {
  const root = replacedCopy(REPLACEMENT);
  // The single-character fill is a "char" parameter (R47): only replaced, never grown into a multi-character fill.
  write(root, `.depkill/${PAD}/accepted.json`, JSON.stringify([{ caseId: GENERATED.id, reason: 'multi-character fills are cut to the target width; no caller passes one' }]));
  const result = await runGate({ ...detectProject(root), ts: typescript }, PAD, { skipTests: true });
  assert.equal(check(result, 'holdout').status, 'pass', check(result, 'holdout').detail);
  assert.equal(result.holdoutCases, 6);
  assert.equal(result.pass, true, JSON.stringify(result.checks, null, 2));
  for (let seed = 1000; seed < 1020; seed++) {
    const { check: holdout, compared } = await holdoutOf(root, seed);
    assert.equal(holdout.status, 'pass', `seed ${seed}: ${holdout.detail}`);
    assert.equal(compared, 6);
  }
});

test('R46: the holdout seed is derived from the replacement and cases.jsonl: same files, same holdout inputs', async () => {
  const root = replacedCopy(LOOP_REPLACEMENT);
  const project = { ...detectProject(root), ts: typescript };
  const first = await runGate(project, PAD, { skipTests: true });
  const second = await runGate(project, PAD, { skipTests: true });
  assert.equal(first.holdoutSeed, second.holdoutSeed);
  assert.equal(first.holdoutSeed, holdoutSeedFor(first.fingerprint));
  assert.ok(Number.isInteger(first.holdoutSeed) && first.holdoutSeed >= 0 && first.holdoutSeed < 2 ** 31);
  const cases = recordedCases(root);
  const real = cases.filter((c) => c.source !== 'generated');
  const argsOf = (seed: number): string => JSON.stringify(generateHoldoutInputs(real, cases, seed).map((c) => c.args));
  assert.equal(argsOf(first.holdoutSeed), argsOf(second.holdoutSeed));
  assert.equal(holdoutSeedFor({ ...first.fingerprint, 'package.json': 'other' }), first.holdoutSeed, 'package.json does not pick the holdout');

  write(root, 'src/vendor/pad-left.js', LOOP_REPLACEMENT.replace('padLeft;', 'padLeft; '));
  const changed = await runGate(project, PAD, { skipTests: true });
  assert.notEqual(changed.holdoutSeed, first.holdoutSeed);
  assert.notEqual(argsOf(changed.holdoutSeed), argsOf(first.holdoutSeed));
});

test('R48 / C1: holdout is skipped when no real case has a perturbable argument or every nearby input is already recorded', async () => {
  const root = replacedCopy(LOOP_REPLACEMENT);
  const project = { ...detectProject(root), ts: typescript };
  const files = resolveReplacementFiles(project, PAD);
  const real = (args: Case['args'], id = 'r'): Case => ({ id, exportId: '#default', source: 'callsite', args, outcome: { kind: 'return', value: 'x', argsAfter: args } });
  const none = await holdoutCheck(project, PAD, [real([{ $u: 1 }, null])], files, 1);
  assert.deepEqual(none, { check: { name: 'holdout', status: 'skipped', detail: 'no perturbable arguments in real usage' }, compared: 0 });
  // A boolean has one perturbation, and it is already recorded: perturbable, but nothing fresh to compare (C1).
  const exhausted = await holdoutCheck(project, PAD, [real([true]), { ...real([false], 'g'), source: 'generated' }], files, 1);
  assert.deepEqual(exhausted, { check: { name: 'holdout', status: 'skipped', detail: 'all nearby inputs already recorded' }, compared: 0 });
});

test('C1: real usage that already covers every nearby input skips the holdout instead of failing the gate', async () => {
  const root = replacedCopy(LOOP_REPLACEMENT);
  const project = { ...detectProject(root), ts: typescript };
  const files = resolveReplacementFiles(project, PAD);
  const real = (args: Case['args'], id: string): Case => ({ id, exportId: '#default', source: 'callsite', args, outcome: { kind: 'return', value: 'x', argsAfter: args } });
  for (const seed of [1, 2, 3]) {
    const covered = await holdoutCheck(project, PAD, [real([true], 'a'), real([false], 'b')], files, seed);
    assert.equal(covered.check.status, 'skipped', `seed ${seed}: ${covered.check.detail}`);
    assert.equal(covered.check.detail, 'all nearby inputs already recorded');
    assert.equal(covered.compared, 0);
  }
});

test('C3: the holdout seed ignores CRLF vs LF in replacement files; the gate fingerprint does not', async () => {
  const lf = replacedCopy(LOOP_REPLACEMENT);
  const crlf = replacedCopy(LOOP_REPLACEMENT.replaceAll('\n', '\r\n'));
  const lfProject = { ...detectProject(lf), ts: typescript };
  const crlfProject = { ...detectProject(crlf), ts: typescript };
  assert.notDeepEqual(computeGateFingerprint(lfProject, PAD), computeGateFingerprint(crlfProject, PAD), 'card integrity still sees every byte');
  const seed = holdoutSeedFor(holdoutFingerprint(lfProject, PAD));
  assert.equal(holdoutSeedFor(holdoutFingerprint(crlfProject, PAD)), seed);
  assert.equal(seed, holdoutSeedFor(computeGateFingerprint(lfProject, PAD)), 'LF files: same seed as before C3');
  const gated = await runGate(crlfProject, PAD, { skipTests: true });
  assert.equal(gated.holdoutSeed, seed);
});

test('R43 (f): holdout is skipped when record could not snapshot the original, and fails without a snapshot', async () => {
  const root = replacedCopy(LOOP_REPLACEMENT);
  const metaFile = join(root, '.depkill', PAD, 'meta.json');
  const meta = readJson<Record<string, unknown>>(metaFile);
  assert.equal(meta.holdoutAvailable, true);

  writeFileSync(metaFile, JSON.stringify({ ...meta, holdoutAvailable: false, holdoutReason: 'native addon in the dependency closure (x@1.0.0)' }));
  const result = await runGate({ ...detectProject(root), ts: typescript }, PAD, { skipTests: true });
  assert.deepEqual(check(result, 'holdout'), { name: 'holdout', status: 'skipped', detail: 'original not runnable after removal: native addon in the dependency closure (x@1.0.0)' });
  assert.equal(result.holdoutCases, 0);
  assert.equal(result.pass, true, 'a skipped holdout is shown on the card, not a failure');
  assert.match(renderGate(result, { color: false }), /^– holdout +original not runnable after removal: native addon/m);

  writeFileSync(metaFile, JSON.stringify(meta));
  rmSync(join(root, '.depkill', PAD, 'runtime'), { recursive: true, force: true });
  const missing = (await holdoutOf(root, 1)).check;
  assert.equal(missing.status, 'fail');
  assert.match(missing.detail, /re-run depkill record/);

  const { holdoutAvailable: _dropped, ...legacy } = meta;
  writeFileSync(metaFile, JSON.stringify(legacy));
  assert.match((await holdoutOf(root, 1)).check.detail, /re-run depkill record/, 'a pre-R43 record fails closed');
});

// --- unit: case checks ------------------------------------------------------------------------------

const ret = (value: string): Case['outcome'] => ({ kind: 'return', value, argsAfter: [] });
const mk = (id: string, source: Case['source'], outcome: Case['outcome'] = ret('x')): Case => ({ id, exportId: '#default', source, args: [], outcome });
const failure = (c: Case): CheckResult['failures'][number] => ({ caseId: c.id, exportId: c.exportId, source: c.source, expected: c.outcome, actual: ret('y') });

test('cases-real: passes on matching real cases, fails without real evidence (R27) or on any real failure', () => {
  const cases = [mk('a', 'callsite'), mk('b', 'agent'), mk('g', 'generated'), mk('u', 'callsite', { kind: 'unsupported', reason: 'timeout' })];
  const ok: CheckResult = { pkg: PAD, total: 3, passed: 3, skipped: 1, failures: [] };
  assert.deepEqual(casesRealCheck(PAD, cases, ok), { check: { name: 'cases-real', status: 'pass', detail: '2/2 real-usage cases match' }, compared: 2 });

  const onlyGenerated = [mk('g', 'generated'), mk('u', 'callsite', { kind: 'unsupported', reason: 'timeout' })];
  const none = casesRealCheck(PAD, onlyGenerated, { pkg: PAD, total: 1, passed: 1, skipped: 1, failures: [] });
  assert.equal(none.check.status, 'fail');
  assert.equal(none.compared, 0);
  assert.match(none.check.detail, /no real-usage evidence: add inputs to \.depkill\/pad-left-lite\/inputs\.mjs and re-record/);

  const many = Array.from({ length: 7 }, (_, i) => mk(`r${i}`, i % 2 === 0 ? 'callsite' : 'agent'));
  const bad = casesRealCheck(PAD, many, { pkg: PAD, total: 7, passed: 0, skipped: 0, failures: many.map(failure) });
  assert.equal(bad.check.status, 'fail');
  assert.match(bad.check.detail, /0\/7/);
  assert.match(bad.check.detail, /r0, r1, r2, r3, r4/);
  assert.ok(!bad.check.detail.includes('r5'));
  assert.match(bad.check.detail, /depkill check pad-left-lite/);
});

const mkFor = (id: string, exportId: string, source: Case['source'], outcome: Case['outcome'] = ret('x')): Case => ({ ...mk(id, source, outcome), exportId });
const unsupported: Case['outcome'] = { kind: 'unsupported', reason: 'returns a function' };

test('C1: cases-real needs comparable real evidence for every used export', () => {
  const ok: CheckResult = { pkg: PAD, total: 0, passed: 0, skipped: 0, failures: [] };
  // A cookie-session-like factory: one comparable throw, every other real case returns a function.
  const factory = [
    mkFor('t', '#default', 'agent', { kind: 'throw', name: 'TypeError', message: 'keys required' }),
    mkFor('f1', '#default', 'callsite', unsupported), mkFor('f2', '#default', 'agent', unsupported),
  ];
  const noOp = casesRealCheck(PAD, factory, ok, { exportIds: ['#default'], exportKinds: { '#default': 'function' } });
  assert.equal(noOp.check.status, 'fail');
  assert.match(noOp.check.detail, /`#default` cannot be proven \(1 of 3 real cases comparable; add inputs to \.depkill\/pad-left-lite\/inputs\.mjs or pick another package\)/);

  // #sign covered, #unsign used but only generated cases: fails naming #unsign only.
  const signed = [mkFor('s', '#sign', 'callsite'), mkFor('u', '#unsign', 'generated')];
  const partial = casesRealCheck(PAD, signed, ok, { exportIds: ['#sign', '#unsign'], exportKinds: { '#sign': 'function', '#unsign': 'function' } });
  assert.equal(partial.check.status, 'fail');
  assert.match(partial.check.detail, /`#unsign` cannot be proven \(0 of 0 real cases comparable/);
  assert.ok(!partial.check.detail.includes('`#sign`'));

  // Equal comparable and uncomparable real cases are enough; `#*` is never judged.
  const half = [mkFor('a', '#sign', 'callsite'), mkFor('b', '#sign', 'agent', unsupported), mkFor('c', '#unsign', 'agent')];
  assert.equal(casesRealCheck(PAD, half, ok, { exportIds: ['#*', '#sign', '#unsign'] }).check.status, 'pass');

  // A plain-value export needs one compared case from any source (the constant capture is generated).
  const values = [mkFor('v', '#VERSION', 'generated'), mkFor('s', '#sign', 'callsite')];
  assert.equal(casesRealCheck(PAD, values, ok, { exportIds: ['#VERSION', '#sign'], exportKinds: { '#VERSION': 'value', '#sign': 'function' } }).check.status, 'pass');
  const valueOnly = casesRealCheck(PAD, [mkFor('v', '#VERSION', 'generated')], ok, { exportIds: ['#VERSION'], exportKinds: { '#VERSION': 'value' } });
  assert.equal(valueOnly.check.status, 'pass', valueOnly.check.detail);
  const valueMissing = casesRealCheck(PAD, [mkFor('v', '#VERSION', 'generated', unsupported), mkFor('s', '#sign', 'callsite')], ok,
    { exportIds: ['#VERSION', '#sign'], exportKinds: { '#VERSION': 'value', '#sign': 'function' } });
  assert.match(valueMissing.check.detail, /`#VERSION` cannot be proven/);
});

test('C1: a no-op replacement of a middleware factory fails the gate (recorded through record + gate)', async () => {
  const root = fixtureCopy();
  const pkgDir = join(root, 'node_modules', 'session-lite');
  write(root, 'node_modules/session-lite/package.json', JSON.stringify({ name: 'session-lite', version: '1.0.0', main: 'index.js' }));
  write(root, 'node_modules/session-lite/index.js', [
    "'use strict';",
    'module.exports = function session(options) {',
    "  if (!options || !Array.isArray(options.keys)) throw new TypeError('keys required');",
    '  const name = options.name || "session";',
    '  return function middleware(req, res, next) { req[name] = { keys: options.keys.length }; next(); };',
    '};',
    ''].join('\n'));
  assert.ok(pkgDir);
  editPackageJson(root, (pkg) => ({ ...pkg, dependencies: { ...pkg.dependencies, 'session-lite': '^1.0.0' } }));
  write(root, 'src/app.js', "const session = require('session-lite');\nsession({ keys: ['a'] });\n");
  write(root, '.depkill/session-lite/inputs.mjs', "export default { '#default': [[{ keys: ['k'] }], [{}]] };\n");
  await runRecord({ ...detectProject(root), ts: typescript }, 'session-lite', { maxGenerated: 0, log: quiet });

  write(root, 'src/vendor/session-lite.js', [
    "'use strict';",
    'module.exports = function session(options) {',
    "  if (!options || !Array.isArray(options.keys)) throw new TypeError('keys required');",
    '  return function middleware(req, res, next) { next(); };',
    '};',
    ''].join('\n'));
  write(root, '.depkill/session-lite/config.json', JSON.stringify({ replacement: 'src/vendor/session-lite.js' }));
  write(root, 'src/app.js', "const session = require('./vendor/session-lite.js');\nsession({ keys: ['a'] });\n");
  editPackageJson(root, (pkg) => withoutDep(pkg, 'session-lite'));
  rmSync(pkgDir, { recursive: true, force: true });

  const result = await runGate({ ...detectProject(root), ts: typescript }, 'session-lite', { skipTests: true });
  assert.equal(result.pass, false);
  assert.equal(check(result, 'cases-real').status, 'fail');
  assert.match(check(result, 'cases-real').detail, /`#default` cannot be proven \(1 of 3 real cases comparable/);
});

test('cases-generated: only accepted failures with honest reasons pass', () => {
  const g1 = mk('g1', 'generated');
  const g2 = mk('g2', 'generated');
  const real = mk('c1', 'callsite');
  // 20 compared generated cases: up to 2 accepted mismatches (10%) are allowed (R42).
  const others = Array.from({ length: 18 }, (_, i) => mk(`g${i + 3}`, 'generated'));
  const cases = [g1, g2, real, ...others];
  const result: CheckResult = { pkg: PAD, total: 21, passed: 19, skipped: 0, failures: [failure(g1), failure(g2)] };

  const none = casesGeneratedCheck(PAD, cases, result, undefined);
  assert.equal(none.check.status, 'fail');
  assert.match(none.check.detail, /g1, g2/);
  assert.match(none.check.detail, /accepted\.json/);
  assert.equal(none.compared, 20);
  assert.equal(none.accepted, 0);

  const all = casesGeneratedCheck(PAD, cases, result, [{ caseId: 'g1', reason: 'NaN width' }, { caseId: 'g2', reason: 'huge width' }]);
  assert.equal(all.check.status, 'pass', all.check.detail);
  assert.equal(all.accepted, 2);

  const partial = casesGeneratedCheck(PAD, cases, result, [{ caseId: 'g1', reason: 'NaN width' }]);
  assert.equal(partial.check.status, 'fail');
  assert.match(partial.check.detail, /g2/);
  assert.equal(partial.accepted, 1);

  const blank = casesGeneratedCheck(PAD, cases, result, [{ caseId: 'g1', reason: '   ' }, { caseId: 'g2', reason: 'ok' }]);
  assert.equal(blank.check.status, 'fail');
  assert.match(blank.check.detail, /reason/);

  const stale = casesGeneratedCheck(PAD, cases, result, [{ caseId: 'g1', reason: 'a' }, { caseId: 'g2', reason: 'b' }, { caseId: 'gone', reason: 'c' }]);
  assert.equal(stale.check.status, 'fail');
  assert.match(stale.check.detail, /gone/);

  const realAccepted = casesGeneratedCheck(PAD, cases, result, [{ caseId: 'g1', reason: 'a' }, { caseId: 'g2', reason: 'b' }, { caseId: 'c1', reason: 'c' }]);
  assert.equal(realAccepted.check.status, 'fail');
  assert.match(realAccepted.check.detail, /c1/);

  for (const malformed of [{}, 'x', [1], [{ caseId: 1, reason: 'x' }], [{ caseId: 'g1' }]]) {
    assert.equal(casesGeneratedCheck(PAD, cases, result, malformed).check.status, 'fail', JSON.stringify(malformed));
  }

  const clean = casesGeneratedCheck(PAD, cases, { ...result, failures: [] }, undefined);
  assert.equal(clean.check.status, 'pass');
  assert.equal(clean.check.detail, '20/20 generated cases match');
});

test('cases-generated (R42): accepted mismatches may not exceed 10% of the compared generated cases', () => {
  const generated = Array.from({ length: 20 }, (_, i) => mk(`g${i}`, 'generated'));
  const accept = (n: number) => generated.slice(0, n).map((c) => ({ caseId: c.id, reason: 'documented difference' }));
  const run = (n: number) => casesGeneratedCheck(PAD, generated, { pkg: PAD, total: 20, passed: 20 - n, skipped: 0, failures: generated.slice(0, n).map(failure) }, accept(n));
  const atLimit = run(2);
  assert.equal(atLimit.check.status, 'pass', atLimit.check.detail);
  assert.equal(atLimit.accepted, 2);
  const over = run(3);
  assert.equal(over.check.status, 'fail');
  assert.equal(over.check.detail, 'too many accepted mismatches (3 of 20); fix the replacement instead of accepting');
  assert.equal(over.accepted, 3);
  const all = run(20);
  assert.match(all.check.detail, /too many accepted mismatches \(20 of 20\)/);
});

test('removed / no-new-deps compare package.json with the baseline', () => {
  const baseline: PackageJson = { dependencies: { [PAD]: '1', a: '1' }, devDependencies: { b: '1' } };
  const [removed, noNew] = dependencyChecks(PAD, { dependencies: { a: '2' }, devDependencies: { b: '1' } }, baseline);
  assert.equal(removed.status, 'pass');
  assert.equal(noNew.status, 'pass');

  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    const [r] = dependencyChecks(PAD, { [field]: { [PAD]: '1' } }, baseline);
    assert.equal(r.status, 'fail', field);
    assert.match(r.detail, new RegExp(field));
  }

  const [, added] = dependencyChecks(PAD, { dependencies: { a: '1', c: '1' }, peerDependencies: { d: '1' } }, baseline);
  assert.equal(added.status, 'fail');
  assert.match(added.detail, /c, d/);

  const [, selfAdded] = dependencyChecks(PAD, { dependencies: { a: '1' }, devDependencies: { b: '1', depkill: '^0.1.0' } }, baseline);
  assert.equal(selfAdded.status, 'pass', 'depkill itself is exempted from no-new-deps');

  const [r, n] = dependencyChecks(PAD, {}, null);
  assert.equal(r.status, 'fail');
  assert.equal(n.status, 'fail');
  assert.match(r.detail, /re-run depkill record/);
  assert.match(n.detail, /re-run depkill record/);
});

// --- unit: typecheck and tests -------------------------------------------------------------------

test('runShell captures the last 40 lines of failing output and enforces the timeout', async () => {
  const cwd = fixtureCopy();
  const ok = await runShell('node -e "process.exit(0)"', cwd, 60_000);
  assert.deepEqual([ok.code, ok.timedOut], [0, false]);

  const script = "for (let i = 1; i <= 100; i++) console.log('line ' + i); console.error('boom'); process.exit(3)";
  const bad = await runShell(`node -e "${script}"`, cwd, 60_000);
  assert.equal(bad.code, 3);
  assert.match(bad.output, /boom/);
  assert.ok(!bad.output.split('\n').includes('line 50'), 'only the tail is kept');
  assert.ok(bad.output.split('\n').length <= 40);

  const started = Date.now();
  const hung = await runShell('node -e "setTimeout(() => {}, 60000)"', cwd, 1_000);
  assert.equal(hung.timedOut, true);
  assert.ok(Date.now() - started < 30_000);
});

test('typecheck runs the project tsc when there is a tsconfig, else it is skipped', async () => {
  const root = fixtureCopy();
  const plain = { ...detectProject(root), ts: typescript };
  assert.equal((await typecheckCheck(plain)).status, 'skipped');

  // Make the project's own TypeScript resolvable from its root (a junction needs no privileges on Windows).
  symlinkSync(typescriptDir, join(root, 'node_modules', 'typescript'), 'junction');
  write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, files: ['check.ts'] }));
  write(root, 'check.ts', 'export const n: number = 1;\n');
  const project: ProjectInfo = { ...detectProject(root), ts: typescript };
  assert.equal(project.hasTsconfig, true);
  const good = await typecheckCheck(project);
  assert.equal(good.status, 'pass', good.detail);

  write(root, 'check.ts', "export const n: number = 'not a number';\n");
  const bad = await typecheckCheck(project);
  assert.equal(bad.status, 'fail');
  assert.match(bad.detail, /check\.ts/);
  assert.match(bad.detail, /TS2322/);

  assert.equal((await typecheckCheck({ ...project, ts: null })).status, 'skipped');
});

test('renderGate prints one line per check and the pass footer', () => {
  const result: GateResult = {
    pkg: PAD, pass: true, realCases: 1, generatedCases: 0, acceptedMismatches: 0, at: new Date(0).toISOString(), sandboxed: true, fingerprint: {},
    holdoutCases: 6, holdoutSeed: 42,
    checks: [{ name: 'cases-real', status: 'pass', detail: '1/1 real-usage cases match' }, { name: 'tests', status: 'skipped', detail: '--skip-tests' }],
  };
  const text = renderGate(result, { color: false });
  assert.match(text, /^✓ cases-real +1\/1 real-usage cases match$/m);
  assert.match(text, /^– tests +--skip-tests$/m);
  assert.match(text, /Gate passed\. Run depkill card\./);
  assert.match(text, /^holdout: 6 fresh cases$/m);
  const failing = renderGate({ ...result, pass: false, checks: [{ name: 'removed', status: 'fail', detail: 'still in dependencies\nsecond line' }] }, { color: false });
  assert.match(failing, /^✗ removed +still in dependencies$/m);
  assert.match(failing, /^ +second line$/m);
  assert.ok(!failing.includes('Gate passed'));
  assert.ok(!text.includes('Accepted generated mismatches'));
  assert.match(text, /^runtime sandbox: on$/m);
  assert.match(renderGate({ ...result, sandboxed: false }, { color: false }), /^runtime sandbox: off \(needs Node 22\.13\+ or 23\.5\+ for stable --permission\)$/m);
  const accepted = renderGate({ ...result, acceptedMismatches: 2 }, { color: false });
  assert.match(accepted, /^Accepted generated mismatches: 2 \(see \.depkill\/pad-left-lite\/accepted\.json\)$/m);
});

test('m2 & I5: wired fails when replacement is unimported; ships fails when published code imports an unshipped replacement', async () => {
  const root = replacedCopy(LOOP_REPLACEMENT);
  // 1) Remove the import of ./vendor/pad-left.js -> wired fails.
  write(root, 'src/index.js', "console.log('unused replacement');\n");
  const unwired = await runGate({ ...detectProject(root), ts: typescript }, PAD, { skipTests: true });
  assert.equal(unwired.pass, false);
  assert.equal(check(unwired, 'wired').status, 'fail');
  assert.match(check(unwired, 'wired').detail, /replacement src\/vendor\/pad-left\.js is not imported anywhere/);

  // 2) Restore import, set package.json files: ['src/index.js'] (omits src/vendor/) -> ships fails.
  write(root, 'src/index.js', "const padLeft = require('./vendor/pad-left.js');\npadLeft('5', 3, '0');\n");
  editPackageJson(root, (pkg) => ({ ...pkg, files: ['src/index.js'] }));
  const unshipped = await runGate({ ...detectProject(root), ts: typescript }, PAD, { skipTests: true });
  assert.equal(unshipped.pass, false);
  assert.equal(check(unshipped, 'wired').status, 'pass');
  assert.equal(check(unshipped, 'ships').status, 'fail');
  assert.match(check(unshipped, 'ships').detail, /replacement src\/vendor\/pad-left\.js is not included in package\.json files; it won't be published/);

  // 3) Include src/vendor/ in files -> ships passes.
  editPackageJson(root, (pkg) => ({ ...pkg, files: ['src/index.js', 'src/vendor/'] }));
  const shipped = await runGate({ ...detectProject(root), ts: typescript }, PAD, { skipTests: true });
  assert.equal(check(shipped, 'ships').status, 'pass');
  assert.equal(shipped.pass, true);
});

test('ships: handles directory globs like lib/* and always-shipped main/bin', () => {
  assert.equal(isCoveredByFiles('lib/vendor/foo.js', ['lib/*']), true);
  assert.equal(isCoveredByFiles('lib/vendor/foo.js', ['lib/*.js']), false);
  assert.equal(isCoveredByFiles('lib/vendor/foo.js', ['lib/*', '!lib/vendor/*']), false);

  const root = fixtureCopy();
  const baseProject = detectProject(root);
  const files = { root: join(root, 'src', 'vendor', 'r.js'), subpaths: {} };
  const importers = new Map([['src/vendor/r.js', ['index.js']]]);

  const mainFail = shipsCheck(
    { ...baseProject, pkg: { ...baseProject.pkg, main: 'index.js', files: ['dist/'] } },
    files,
    importers,
  );
  assert.equal(mainFail.status, 'fail');

  const globPass = shipsCheck(
    { ...baseProject, pkg: { ...baseProject.pkg, main: 'index.js', files: ['dist/', 'src/*'] } },
    files,
    importers,
  );
  assert.equal(globPass.status, 'pass');

  const binPass = shipsCheck(
    { ...baseProject, pkg: { ...baseProject.pkg, main: 'index.js', bin: { cli: './src/vendor/r.js' }, files: ['dist/'] } },
    files,
    importers,
  );
  assert.equal(binPass.status, 'pass');
});
