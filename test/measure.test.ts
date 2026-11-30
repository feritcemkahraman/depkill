import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { findLockfile, installCommand, measureInstall, measureProject, type InstallRunner } from '../src/measure.js';
import { DepkillError } from '../src/types.js';
import { writeJson } from '../src/util/fs.js';

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function write(root: string, rel: string, text: string): void {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

test('installCommand: frozen, script-free installs per package manager', () => {
  assert.deepEqual(installCommand('npm'), { cmd: 'npm', args: ['ci', '--ignore-scripts', '--no-audit', '--no-fund'] });
  assert.deepEqual(installCommand('pnpm'), { cmd: 'pnpm', args: ['install', '--frozen-lockfile', '--ignore-scripts'] });
  assert.ok(installCommand('pnpm').args.includes('--frozen-lockfile'));
  assert.ok(installCommand('pnpm').args.includes('--ignore-scripts'));
  assert.deepEqual(installCommand('yarn'), { cmd: 'yarn', args: ['install', '--frozen-lockfile', '--ignore-scripts'] });
  assert.deepEqual(installCommand('yarn-berry'), { cmd: 'yarn', args: ['install', '--immutable', '--mode=skip-build'], env: { YARN_NODE_LINKER: 'node-modules' } });
});

test('installCommand: offline and lockfile-less variants', () => {
  assert.deepEqual(installCommand('npm', { offline: true }).args, ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--offline']);
  assert.ok(installCommand('pnpm', { offline: true }).args.includes('--offline'));
  assert.ok(installCommand('yarn', { offline: true }).args.includes('--offline'));
  assert.deepEqual(installCommand('yarn-berry', { offline: true }).env, { YARN_NODE_LINKER: 'node-modules', YARN_ENABLE_NETWORK: '0' });
  assert.deepEqual(installCommand('npm', { lockfile: false }).args, ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false']);
  assert.deepEqual(installCommand('pnpm', { lockfile: false }).args, ['install', '--no-frozen-lockfile', '--ignore-scripts']);
  assert.deepEqual(installCommand('yarn', { lockfile: false }).args, ['install', '--ignore-scripts', '--no-lockfile']);
  assert.deepEqual(installCommand('yarn-berry', { lockfile: false }).args, ['install', '--no-immutable', '--mode=skip-build']);
});

test('findLockfile: the lockfile of the package manager, or null', () => {
  const dir = tempDir('depkill-measure-');
  assert.equal(findLockfile(dir, 'npm'), null);
  write(dir, 'npm-shrinkwrap.json', '{}');
  assert.equal(findLockfile(dir, 'npm'), join(dir, 'npm-shrinkwrap.json'));
  write(dir, 'package-lock.json', '{}');
  assert.equal(findLockfile(dir, 'npm'), join(dir, 'package-lock.json'));
  assert.equal(findLockfile(dir, 'pnpm'), null);
  write(dir, 'yarn.lock', '');
  assert.equal(findLockfile(dir, 'yarn'), join(dir, 'yarn.lock'));
  assert.equal(findLockfile(dir, 'yarn-berry'), join(dir, 'yarn.lock'));
});

const A_MANIFEST = JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { b: '^1.0.0' }, scripts: { postinstall: 'node x.js' } });
const B_MANIFEST = JSON.stringify({ name: 'b', version: '2.0.0' });
const D_MANIFEST = JSON.stringify({ name: 'd', version: '3.0.0' });
const INDEX = 'module.exports = 1;\n';
const size = (manifest: string): number => Buffer.byteLength(manifest) + Buffer.byteLength(INDEX);

/** A project dir with package.json (a prod, d dev), a lockfile and an .npmrc. */
function manifestDir(): string {
  const dir = tempDir('depkill-measure-');
  writeJson(join(dir, 'package.json'), { name: 'app', version: '1.0.0', dependencies: { a: '^1.0.0' }, devDependencies: { d: '^3.0.0' } });
  write(dir, 'package-lock.json', '{"lockfileVersion":3}');
  write(dir, 'src/index.js', 'secret source');
  return dir;
}

/** Fake install: records what it saw, then lays out node_modules like npm would. */
function fakeInstall(seen: Array<{ cwd: string; files: string[]; cmd: string; args: string[]; npmrc: string | null }>): InstallRunner {
  return async (cwd, command) => {
    const files = ['package.json', 'package-lock.json', '.npmrc', 'src'].filter((name) => existsSync(join(cwd, name)));
    seen.push({ cwd, files, cmd: command.cmd, args: command.args, npmrc: existsSync(join(cwd, '.npmrc')) ? readFileSync(join(cwd, '.npmrc'), 'utf8') : null });
    for (const [name, manifest] of [['a', A_MANIFEST], ['b', B_MANIFEST], ['d', D_MANIFEST]] as const) {
      write(cwd, `node_modules/${name}/package.json`, manifest);
      write(cwd, `node_modules/${name}/index.js`, INDEX);
    }
    return { code: 0, timedOut: false, output: 'added 3 packages' };
  };
}

test('measureInstall copies only the manifest, lockfile and config into a fresh temp dir and measures the graph', async () => {
  const dir = manifestDir();
  const config = tempDir('depkill-measure-');
  write(config, '.npmrc', 'registry=https://registry.npmjs.org/\n');
  const seen: Parameters<typeof fakeInstall>[0] = [];
  const fetchCalls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    fetchCalls.push(String(url));
    return new Response(JSON.stringify({ maintainers: [{ name: String(url).includes('/a/') ? 'alice' : 'bob' }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const measurement = await measureInstall(dir, 'npm', { offline: false, configDir: config, install: fakeInstall(seen) });
    assert.deepEqual(measurement, {
      packages: 3, prodPackages: 2, bytes: size(A_MANIFEST) + size(B_MANIFEST) + size(D_MANIFEST), prodBytes: size(A_MANIFEST) + size(B_MANIFEST),
      installScripts: 1, maintainers: 2,
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetchCalls.length, 3);
  assert.equal(seen.length, 1);
  const [{ cwd, files, cmd, args, npmrc }] = seen as [typeof seen[number]];
  assert.notEqual(cwd, dir);
  assert.equal(dirname(cwd), realpathSync(tmpdir()));
  assert.match(basename(cwd), /^depkill-/);
  assert.deepEqual(files, ['package.json', 'package-lock.json', '.npmrc'], 'no project sources are copied');
  assert.equal(npmrc, 'registry=https://registry.npmjs.org/\n');
  assert.deepEqual({ cmd, args }, installCommand('npm'));
  assert.ok(!existsSync(cwd), 'the temp install is removed');
});

test('measureInstall --offline uses the offline flag and never fetches maintainers', async () => {
  const dir = manifestDir();
  const seen: Parameters<typeof fakeInstall>[0] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => assert.fail('offline must not fetch')) as typeof fetch;
  try {
    const measurement = await measureInstall(dir, 'npm', { offline: true, install: fakeInstall(seen) });
    assert.equal(measurement.maintainers, null);
    assert.equal(measurement.packages, 3);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(seen[0]!.args, installCommand('npm', { offline: true }).args);
});

test('measureProject without a lockfile installs without one and says so', async () => {
  const dir = manifestDir();
  rmSync(join(dir, 'package-lock.json'));
  const seen: Parameters<typeof fakeInstall>[0] = [];
  const result = await measureProject(dir, 'npm', { offline: true, install: fakeInstall(seen) });
  assert.equal(result.withoutLockfile, true);
  assert.deepEqual(seen[0]!.args, ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', '--offline']);
  assert.deepEqual(seen[0]!.files, ['package.json']);
  assert.equal(result.graph.direct.prod.get('a'), 'node_modules/a');
  assert.equal((await measureProject(manifestDir(), 'npm', { offline: true, install: fakeInstall([]) })).withoutLockfile, false);
});

test('a failed install is a DepkillError with the last 20 lines, and the temp dir is still removed', async () => {
  const dir = manifestDir();
  let cwd = '';
  const output = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const install: InstallRunner = async (at) => {
    cwd = at;
    write(at, 'node_modules/half/package.json', '{}');
    return { code: 1, timedOut: false, output };
  };
  await assert.rejects(measureInstall(dir, 'npm', { offline: false, install }), (error: unknown) => {
    assert.ok(error instanceof DepkillError);
    assert.equal(error.exitCode, 2);
    assert.match(error.message, /npm ci --ignore-scripts --no-audit --no-fund failed \(exit code 1\)/);
    assert.ok(error.message.includes('line 11\n'));
    assert.ok(error.message.endsWith('line 30'));
    assert.ok(!error.message.includes('line 10\n'));
    return true;
  });
  assert.ok(cwd !== '' && !existsSync(cwd));

  await assert.rejects(measureInstall(dir, 'npm', { offline: true, install }), /offline.*cache/i);
  await assert.rejects(measureInstall(dir, 'npm', { offline: false, install: async () => ({ code: null, timedOut: true, output: '' }) }), /timed out after 10 minutes/);
  await assert.rejects(measureInstall(dir, 'npm', { offline: false, install: async () => { throw new Error('spawn npm ENOENT'); } }), (error: unknown) => {
    assert.ok(error instanceof Error && /ENOENT/.test(error.message));
    return true;
  });
});

test('an install whose node_modules cannot be read is a DepkillError naming the temporary install, and is cleaned up', async () => {
  const dir = manifestDir();
  let cwd = '';
  // "Succeeds" but lays out nothing (e.g. a Plug'n'Play install): dependency "a" cannot be found.
  const install: InstallRunner = async (at) => {
    cwd = at;
    return { code: 0, timedOut: false, output: '' };
  };
  await assert.rejects(measureInstall(dir, 'pnpm', { offline: true, install }), (error: unknown) => {
    assert.ok(error instanceof DepkillError, String(error));
    assert.match(error.message, /^could not read the temporary install \(pnpm\): Cannot find "a"/);
    return true;
  });
  assert.ok(cwd !== '' && !existsSync(cwd));
});

test('measureInstall with a missing package.json is a DepkillError', async () => {
  const dir = tempDir('depkill-measure-');
  await assert.rejects(measureInstall(dir, 'npm', { offline: true, install: fakeInstall([]) }), (error: unknown) => error instanceof DepkillError);
});

test('measureInstall against the registry: is-number@7.0.0 is one package', { skip: !process.env.DEPKILL_NET_TESTS, timeout: 300_000 }, async () => {
  const dir = tempDir('depkill-measure-');
  writeJson(join(dir, 'package.json'), { name: 'net-app', version: '1.0.0', dependencies: { 'is-number': '7.0.0' } });
  const lock = spawnSync('npm install --package-lock-only --ignore-scripts --no-audit --no-fund', { cwd: dir, shell: true, encoding: 'utf8' });
  assert.equal(lock.status, 0, lock.stderr);
  const measurement = await measureInstall(dir, 'npm', { offline: false });
  assert.equal(measurement.packages, 1);
  assert.equal(measurement.prodPackages, 1);
  assert.ok(measurement.bytes > 0);
  assert.equal(measurement.installScripts, 0);
});
