import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { buildGraph, exclusiveClosure } from '../src/graph.js';
import { detectProject } from '../src/project.js';
import { DepkillError, type PackageJson } from '../src/types.js';
import { readJson, writeJson } from '../src/util/fs.js';

// Real paths throughout: project roots and graph dirs are real paths (macOS tmpdir is /var -> /private/var).
const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));

function withTempDir(fn: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-graph-')));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes `<dir>/package.json` (plus optional extra files) and returns the directory. */
function writePkg(dir: string, pkg: PackageJson, files: Record<string, string> = {}): string {
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, 'package.json'), pkg);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

function writePkgAndRead(dir: string, pkg: PackageJson): PackageJson {
  writePkg(dir, pkg);
  return readJson<PackageJson>(join(dir, 'package.json'));
}

const isDepkillError = (e: unknown): boolean => e instanceof DepkillError && e.exitCode === 2;

test('detectProject walks up to the nearest package.json and detects npm', () => {
  const info = detectProject(join(fixture, 'src'));
  assert.equal(info.root, fixture);
  assert.equal(info.pm, 'npm');
  assert.equal(info.lockfile, join(fixture, 'package-lock.json'));
  assert.equal(info.pkg.name, 'basic-app');
  assert.equal(info.hasTsconfig, false);
});

test('detectProject rejects workspaces with exit code 2', () => {
  withTempDir((dir) => {
    cpSync(fixture, dir, { recursive: true });
    const pkg = readJson<PackageJson>(join(dir, 'package.json'));
    writeJson(join(dir, 'package.json'), { ...pkg, workspaces: ['a'] });
    assert.throws(() => detectProject(dir), isDepkillError);
  });
});

test('m6 & m3: detectProject rejects pnpm-workspace.yaml and wraps malformed package.json as DepkillError', () => {
  withTempDir((dir) => {
    cpSync(fixture, dir, { recursive: true });
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    assert.throws(() => detectProject(dir), (e: unknown) => isDepkillError(e) && /pnpm-workspace\.yaml/.test((e as Error).message));
  });
  withTempDir((dir) => {
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{ broken json');
    assert.throws(() => detectProject(dir), (e: unknown) => isDepkillError(e) && /Invalid JSON/.test((e as Error).message));
  });
});

test('detectProject rejects a project without node_modules', () => {
  withTempDir((dir) => {
    writePkg(dir, { name: 'bare' });
    assert.throws(() => detectProject(dir), (e: unknown) => isDepkillError(e) && /node_modules/.test((e as Error).message));
  });
});

test('detectProject rejects a directory tree without package.json', () => {
  withTempDir((dir) => {
    // Assumes no package.json above the OS temp directory.
    assert.throws(() => detectProject(dir), isDepkillError);
  });
});

test('detectProject picks the package manager from the lockfile', () => {
  const cases: Array<[string[], string, string | null]> = [
    [['pnpm-lock.yaml'], 'pnpm', 'pnpm-lock.yaml'],
    [['yarn.lock', '.yarnrc.yml'], 'yarn-berry', 'yarn.lock'],
    [['yarn.lock'], 'yarn', 'yarn.lock'],
    [['package-lock.json'], 'npm', 'package-lock.json'],
    [[], 'npm', null],
  ];
  for (const [files, pm, lockfile] of cases) {
    withTempDir((dir) => {
      writePkg(dir, { name: 'pm-probe' });
      mkdirSync(join(dir, 'node_modules'));
      for (const f of files) writeFileSync(join(dir, f), '');
      const info = detectProject(dir);
      assert.equal(info.pm, pm, `files ${files.join(',')}`);
      assert.equal(info.lockfile, lockfile === null ? null : join(dir, lockfile));
    });
  }
});

test('detectProject loads typescript resolvable from the project, else null', () => {
  withTempDir((dir) => {
    writePkg(dir, { name: 'no-ts' });
    mkdirSync(join(dir, 'node_modules'));
    assert.equal(detectProject(dir).ts, null);
    writePkg(join(dir, 'node_modules', 'typescript'), { name: 'typescript', version: '5.0.0', main: 'index.js' },
      { 'index.js': 'exports.version = "injected";\n' });
    writeFileSync(join(dir, 'tsconfig.json'), '{}');
    const info = detectProject(dir);
    assert.equal(info.ts?.version, 'injected');
    assert.equal(info.hasTsconfig, true);
  });
});

test('buildGraph builds the installed graph of the fixture', () => {
  const info = detectProject(fixture);
  const g = buildGraph(info.root, info.pkg);
  const names = [...g.nodes.values()].map((n) => n.name).sort();
  assert.deepEqual(names, ['esm-only-lite', 'is-number-lite', 'is-odd-lite', 'native-thing', 'pad-left-lite',
    'shared-dev-lite', 'unused-lite']);
  assert.equal(g.direct.prod.size, 5);
  assert.equal(g.direct.dev.size, 1);
  assert.ok(g.direct.dev.has('shared-dev-lite'));

  const isOdd = g.nodes.get(g.direct.prod.get('is-odd-lite')!)!;
  const isNumber = [...g.nodes.values()].find((n) => n.name === 'is-number-lite')!;
  assert.deepEqual(isOdd.deps, [isNumber.id]);
  assert.equal(isOdd.version, '1.0.0');
  assert.equal(isOdd.dir, join(fixture, 'node_modules', 'is-odd-lite'));
  assert.ok(isOdd.sizeBytes > 0);
  assert.equal(isOdd.isNative, false);
  assert.equal(isOdd.hasInstallScript, false);
});

test('buildGraph flags native packages and install scripts', () => {
  const info = detectProject(fixture);
  const g = buildGraph(info.root, info.pkg);
  const native = g.nodes.get(g.direct.prod.get('native-thing')!)!;
  assert.equal(native.isNative, true);
  assert.equal(native.hasInstallScript, true);
});

test('exclusiveClosure excludes packages shared with other direct deps', () => {
  const info = detectProject(fixture);
  const g = buildGraph(info.root, info.pkg);
  assert.deepEqual(exclusiveClosure(g, 'is-odd-lite').map((n) => n.name), ['is-odd-lite']);
  const devNames = exclusiveClosure(g, 'shared-dev-lite').map((n) => n.name);
  assert.ok(devNames.includes('shared-dev-lite'));
  assert.ok(!devNames.includes('is-number-lite'));
  assert.throws(() => exclusiveClosure(g, 'not-a-dep'), isDepkillError);
});

test('exclusiveClosure keeps transitive deps used by nobody else', () => {
  withTempDir((dir) => {
    const nm = join(dir, 'node_modules');
    writePkg(join(nm, 'a'), { name: 'a', version: '1.0.0', dependencies: { b: '1' } });
    writePkg(join(nm, 'b'), { name: 'b', version: '1.0.0' });
    writePkg(join(nm, 'c'), { name: 'c', version: '1.0.0' });
    const pkg = writePkgAndRead(dir, { name: 'root', dependencies: { a: '1', c: '1' } });
    const g = buildGraph(dir, pkg);
    assert.deepEqual(exclusiveClosure(g, 'a').map((n) => n.name), ['a', 'b']);
    assert.deepEqual(exclusiveClosure(g, 'c').map((n) => n.name), ['c']);
  });
});

test('buildGraph resolves nested copies, scoped names, .node files and missing optional deps', () => {
  withTempDir((dir) => {
    const nm = join(dir, 'node_modules');
    writePkg(join(nm, 'a'), { name: 'a', version: '1.0.0', dependencies: { b: '2' }, optionalDependencies: { gone: '1' } });
    writePkg(join(nm, 'a', 'node_modules', 'b'), { name: 'b', version: '2.0.0' });
    writePkg(join(nm, 'b'), { name: 'b', version: '1.0.0' });
    writePkg(join(nm, '@s', 'addon'), { name: '@s/addon', version: '1.0.0', scripts: { postinstall: 'x' } });
    mkdirSync(join(nm, '@s', 'addon', 'build'));
    writeFileSync(join(nm, '@s', 'addon', 'build', 'addon.node'), 'bin');
    const pkg = writePkgAndRead(dir, {
      name: 'root',
      dependencies: { a: '1', b: '1' },
      devDependencies: { '@s/addon': '1' },
      optionalDependencies: { 'not-installed': '1' },
    });
    const g = buildGraph(dir, pkg);
    assert.equal(g.direct.prod.size, 2);
    const a = g.nodes.get(g.direct.prod.get('a')!)!;
    const nestedB = g.nodes.get(a.deps[0]!)!;
    assert.equal(a.deps.length, 1);
    assert.equal(nestedB.version, '2.0.0');
    assert.equal(nestedB.dir, join(nm, 'a', 'node_modules', 'b'));
    assert.equal(g.nodes.get(g.direct.prod.get('b')!)!.version, '1.0.0');
    // nested node_modules are not counted in the parent's size
    assert.equal(a.sizeBytes, Buffer.byteLength(`${JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { b: '2' }, optionalDependencies: { gone: '1' } }, null, 2)}\n`));
    const addon = g.nodes.get(g.direct.dev.get('@s/addon')!)!;
    assert.equal(addon.isNative, true);
    assert.equal(addon.hasInstallScript, true);
    assert.equal(g.nodes.size, 4);
  });
});

test('buildGraph throws when a required dependency is not installed', () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, 'node_modules'));
    const pkg = writePkgAndRead(dir, { name: 'root', dependencies: { missing: '1' } });
    const named = (e: unknown): boolean => isDepkillError(e) && /"missing"/.test((e as Error).message)
      && /npm install/.test((e as Error).message);
    assert.throws(() => buildGraph(dir, pkg), named);
  });
});

test('buildGraph throws when a transitive dependency is not installed', () => {
  withTempDir((dir) => {
    writePkg(join(dir, 'node_modules', 'a'), { name: 'a', version: '1.0.0', dependencies: { ghost: '1' } });
    const pkg = writePkgAndRead(dir, { name: 'root', dependencies: { a: '1' } });
    assert.throws(() => buildGraph(dir, pkg), (e: unknown) => isDepkillError(e) && /"ghost".*a@1\.0\.0/.test((e as Error).message));
  });
});

test('buildGraph skips devDependencies that are not installed', () => {
  withTempDir((dir) => {
    cpSync(fixture, dir, { recursive: true });
    rmSync(join(dir, 'node_modules', 'shared-dev-lite'), { recursive: true, force: true });
    const g = buildGraph(dir, readJson<PackageJson>(join(dir, 'package.json')));
    assert.equal(g.direct.dev.has('shared-dev-lite'), false);
    assert.equal(g.direct.prod.size, 5);
  });
});

test('buildGraph counts the implicit node-gyp install for binding.gyp packages', () => {
  withTempDir((dir) => {
    writePkg(join(dir, 'node_modules', 'gyp-only'), { name: 'gyp-only', version: '1.0.0' }, { 'binding.gyp': '{"targets":[]}\n' });
    const pkg = writePkgAndRead(dir, { name: 'root', dependencies: { 'gyp-only': '1' } });
    const node = buildGraph(dir, pkg).nodes.get('node_modules/gyp-only')!;
    assert.equal(node.isNative, true);
    assert.equal(node.hasInstallScript, true);
  });
});

test('buildGraph follows pnpm-style symlinks to real directories', () => {
  withTempDir((dir) => {
    const store = join(dir, 'node_modules', '.pnpm');
    const realX = join(store, 'x@1.0.0', 'node_modules', 'x');
    const realY = join(store, 'y@1.0.0', 'node_modules', 'y');
    writePkg(realX, { name: 'x', version: '1.0.0', dependencies: { y: '1' } }, { 'index.js': 'module.exports = 1;\n' });
    writePkg(realY, { name: 'y', version: '1.0.0' });
    // y is only reachable as a sibling inside x's virtual store entry, like pnpm lays it out
    symlinkSync(realY, join(store, 'x@1.0.0', 'node_modules', 'y'), 'junction');
    symlinkSync(realX, join(dir, 'node_modules', 'x'), 'junction');
    const pkg = writePkgAndRead(dir, { name: 'root', dependencies: { x: '1' } });
    const g = buildGraph(dir, pkg);
    const x = g.nodes.get(g.direct.prod.get('x')!)!;
    assert.ok(x.sizeBytes > 0);
    assert.equal(x.deps.length, 1);
    assert.equal(g.nodes.get(x.deps[0]!)!.name, 'y');
    assert.deepEqual(exclusiveClosure(g, 'x').map((n) => n.name), ['x', 'y']);
  });
});

test('fixture packages behave as later tasks expect', async () => {
  const req = createRequire(join(fixture, 'package.json'));
  const padLeft = req('pad-left-lite') as (s: string, n: number, c?: string) => string;
  assert.equal(padLeft('5', 3, '0'), '005');
  assert.equal(padLeft('5', 3, 'ab'), 'abab5', 'manual loop, not padStart');
  const esm = await import(pathToFileURL(join(fixture, 'node_modules', 'esm-only-lite', 'index.mjs')).href) as
    { slug(s: string): string; rand(): number };
  assert.equal(esm.slug('Hello World'), 'hello-world');
  assert.equal(typeof esm.rand(), 'number');
  const sub = await import(pathToFileURL(join(fixture, 'node_modules', 'esm-only-lite', 'sub.mjs')).href) as
    { default(o: object, p: string): unknown };
  assert.equal(sub.default({ a: { b: 2 } }, 'a.b'), 2);
  const isOdd = (await import(pathToFileURL(join(fixture, 'node_modules', 'is-odd-lite', 'index.js')).href) as
    { default(n: unknown): boolean }).default;
  assert.equal(isOdd(3), true);
  assert.equal(isOdd(4), false);
  assert.throws(() => isOdd('3'), { name: 'TypeError', message: 'expected a number' });
});

test('detectProject returns the real path of the root', () => {
  withTempDir((dir) => {
    const real = writePkg(join(dir, 'real'), { name: 'linked' });
    mkdirSync(join(real, 'node_modules'));
    symlinkSync(real, join(dir, 'link'), 'junction');
    assert.equal(detectProject(join(dir, 'link')).root, real);
  });
});

test('esm-only-lite types resolve under NodeNext for the root and the subpath', () => {
  const options = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  const containingFile = join(fixture, 'src', 'esm.mjs');
  const cases: Array<[string, string]> = [['esm-only-lite', 'index.d.ts'], ['esm-only-lite/sub', 'sub.d.ts']];
  for (const [specifier, file] of cases) {
    const resolved = ts.resolveModuleName(specifier, containingFile, options, ts.sys).resolvedModule;
    assert.ok(resolved, `${specifier} did not resolve`);
    assert.equal(resolved.extension, ts.Extension.Dts);
    assert.equal(realpathSync(resolved.resolvedFileName), join(fixture, 'node_modules', 'esm-only-lite', file));
  }
});

test('esm-only-lite stays ESM-only: no require/default conditions', () => {
  const manifest = readJson<{ exports: Record<string, Record<string, string>> }>(
    join(fixture, 'node_modules', 'esm-only-lite', 'package.json'));
  for (const conditions of Object.values(manifest.exports)) {
    assert.deepEqual(Object.keys(conditions), ['types', 'import']);
  }
  const req = createRequire(join(fixture, 'package.json'));
  assert.throws(() => req.resolve('esm-only-lite'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});

test('buildGraph honours gypfile: false (no implicit node-gyp install)', () => {
  withTempDir((dir) => {
    writePkg(join(dir, 'node_modules', 'no-gyp'), { name: 'no-gyp', version: '1.0.0', gypfile: false },
      { 'binding.gyp': '{"targets":[]}\n' });
    const pkg = writePkgAndRead(dir, { name: 'root', dependencies: { 'no-gyp': '1' } });
    const node = buildGraph(dir, pkg).nodes.get('node_modules/no-gyp')!;
    assert.equal(node.hasInstallScript, false);
  });
});

test('buildGraph reports a malformed installed package.json as a DepkillError naming the file', () => {
  withTempDir((dir) => {
    const bad = join(dir, 'node_modules', 'broken');
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, 'package.json'), '{ not json');
    const pkg = writePkgAndRead(dir, { name: 'root', dependencies: { broken: '1' } });
    assert.throws(() => buildGraph(dir, pkg),
      (e: unknown) => isDepkillError(e) && (e as Error).message.includes(join(bad, 'package.json')));
  });
});
