import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import type { ScanEntry } from '../src/types.js';
import { readJson, writeJson } from '../src/util/fs.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const version = readJson<{ version: string }>(fileURLToPath(new URL('../../package.json', import.meta.url))).version;
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Runs `main` with stdout/stderr captured. */
async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  const capture = (sink: string[]) => ((chunk: string | Uint8Array): boolean => {
    sink.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture(out);
  process.stderr.write = capture(err);
  try {
    const code = await main(argv);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test('scan --json prints only the ScanEntry array', async () => {
  globalThis.fetch = (async () => { throw new Error('offline scan must not fetch'); }) as typeof fetch;
  const { code, stdout, stderr } = await run(['scan', '--cwd', fixture, '--offline', '--json']);
  assert.equal(code, 0, stderr);
  const entries = JSON.parse(stdout) as ScanEntry[];
  assert.ok(Array.isArray(entries));
  assert.equal(entries.length, 6);
  assert.equal(entries[0]!.status, 'candidate');
  assert.equal(stdout, `${JSON.stringify(entries, null, 2)}\n`);
});

test('global flags may come before the command and --cwd= form works', async () => {
  const { code, stdout } = await run(['--offline', '--json', `--cwd=${fixture}`, 'scan']);
  assert.equal(code, 0);
  assert.ok(Array.isArray(JSON.parse(stdout)));
});

test('scan prints a human table by default', async () => {
  const { code, stdout } = await run(['scan', '--cwd', fixture, '--offline']);
  assert.equal(code, 0);
  assert.match(stdout, /removes\(pkgs\)/);
  assert.match(stdout, /Next: depkill record \S+/);
  assert.ok(!stdout.includes('\u001b['), 'no color when stdout is not a TTY');
});

test('unknown command prints help to stderr and returns 2', async () => {
  const { code, stdout, stderr } = await run(['nope']);
  assert.equal(code, 2);
  assert.equal(stdout, '');
  assert.match(stderr, /Unknown command: nope/);
  assert.match(stderr, /Usage: depkill/);
});

test('missing command returns 2 with help', async () => {
  const { code, stderr } = await run([]);
  assert.equal(code, 2);
  assert.match(stderr, /Usage: depkill/);
});

test('--help prints help and returns 0', async () => {
  const { code, stdout } = await run(['--help']);
  assert.equal(code, 0);
  assert.match(stdout, /Usage: depkill/);
  assert.match(stdout, /scan/);
});

test('--version prints the package version', async () => {
  const { code, stdout } = await run(['--version']);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), version);
});

test('usage errors return 2', async () => {
  assert.equal((await run(['scan', '--cwd'])).code, 2);
  assert.equal((await run(['scan', '--cwd', fixture, '--bogus'])).code, 2);
  assert.equal((await run(['scan', '--cwd', fixture, 'extra'])).code, 2);
});

test('DepkillError message goes to stderr with its exit code', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-cli-')));
  try {
    // A workspaces root is rejected by detectProject with a DepkillError (exit 2).
    writeJson(join(dir, 'package.json'), { name: 'mono', workspaces: ['packages/*'] });
    const { code, stdout, stderr } = await run(['scan', '--cwd', dir, '--offline']);
    assert.equal(code, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /^depkill: .*workspaces/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compiled cli runs main only as the entry point', () => {
  const ran = spawnSync(process.execPath, [cliPath, 'scan', '--cwd', fixture, '--offline', '--json'], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(Array.isArray(JSON.parse(ran.stdout)));

  const bad = spawnSync(process.execPath, [cliPath, 'nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);

  // Importing the module must not run main (this test file itself imports it without side effects).
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL('../src/cli.js', import.meta.url).href)});`], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  assert.equal(imported.stderr, '');
});

test('compiled cli starts with a node shebang', () => {
  assert.equal(readFileSync(cliPath, 'utf8').split(/\r?\n/)[0], '#!/usr/bin/env node');
});
