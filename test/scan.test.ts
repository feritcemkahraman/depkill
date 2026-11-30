import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProject } from '../src/project.js';
import { fetchMaintainers } from '../src/registry.js';
import { loadReplacements, renderScan, runScan, score } from '../src/scan.js';
import type { GraphNode, PackageJson, ScanEntry } from '../src/types.js';
import { readJson, writeJson } from '../src/util/fs.js';
import { formatBytes, visibleWidth } from '../src/util/term.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> | void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-scan-')));
  const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
  try {
    const result = fn(dir);
    if (result instanceof Promise) return result.finally(cleanup);
    cleanup();
    return undefined;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function node(name: string, version = '1.0.0'): GraphNode {
  return { id: `node_modules/${name}`, name, version, dir: name, sizeBytes: 1, hasInstallScript: false, isNative: false, deps: [] };
}

function entry(overrides: Partial<Omit<ScanEntry, 'score'>> = {}): Omit<ScanEntry, 'score'> {
  return {
    name: 'x', kind: 'prod', exclusivePackages: 1, exclusiveBytes: 1024, installScripts: 0, maintainers: null,
    usageSites: 1, exportIds: ['#default'], nativeAlternative: null, status: 'candidate', reason: null, ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const throwingFetch = (async () => {
  throw new Error('fetch must not be called');
}) as typeof fetch;

// --- runScan --------------------------------------------------------------------------------------

test('runScan classifies the fixture dependencies offline', async () => {
  globalThis.fetch = throwingFetch;
  const entries = await runScan(detectProject(fixture), { offline: true });
  const byName = new Map(entries.map((e) => [e.name, e]));

  assert.deepEqual([...byName.keys()].sort(), [
    'esm-only-lite', 'is-odd-lite', 'native-thing', 'pad-left-lite', 'shared-dev-lite', 'unused-lite',
  ]);
  assert.equal(byName.get('native-thing')!.status, 'unsupported');
  assert.equal(byName.get('native-thing')!.reason, 'native module');
  assert.equal(byName.get('unused-lite')!.status, 'unused');
  assert.equal(byName.get('unused-lite')!.reason, 'not imported anywhere — uninstall it, then run your tests (it may be loaded by name at runtime)');
  assert.equal(byName.get('pad-left-lite')!.status, 'candidate');
  assert.equal(byName.get('pad-left-lite')!.reason, null);
  assert.equal(byName.get('pad-left-lite')!.maintainers, null);
  assert.equal(entries[0]!.status, 'candidate');
});

test('runScan fills entry details from graph and usage', async () => {
  const entries = await runScan(detectProject(fixture), { offline: true });
  const byName = new Map(entries.map((e) => [e.name, e]));

  const esm = byName.get('esm-only-lite')!;
  assert.equal(esm.kind, 'prod');
  assert.equal(esm.usageSites, 2);
  assert.deepEqual(esm.exportIds, ['#slug', '/sub#default']);
  assert.equal(esm.exclusivePackages, 1);
  assert.ok(esm.exclusiveBytes > 0);

  // is-number-lite is shared with shared-dev-lite, so only is-odd-lite itself leaves.
  assert.equal(byName.get('is-odd-lite')!.exclusivePackages, 1);
  assert.equal(byName.get('shared-dev-lite')!.kind, 'dev');
  assert.equal(byName.get('shared-dev-lite')!.status, 'unused');
  assert.equal(byName.get('native-thing')!.installScripts, 1);

  for (const e of entries) assert.equal(e.score, score(e));
});

test('runScan sorts candidates by score, then unused, then unsupported', async () => {
  const entries = await runScan(detectProject(fixture), { offline: true });
  const rank = { candidate: 0, unused: 1, unsupported: 2 } as const;
  for (let i = 1; i < entries.length; i += 1) {
    const [prev, cur] = [entries[i - 1]!, entries[i]!];
    assert.ok(rank[prev.status] <= rank[cur.status], `${prev.name} before ${cur.name}`);
    if (prev.status === 'candidate' && cur.status === 'candidate') assert.ok(prev.score >= cur.score);
  }
});

test('runScan applies size and export-count limits after the native rule', async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, 'app');
    cpSync(fixture, root, { recursive: true });
    writeFileSync(join(root, 'node_modules', 'unused-lite', 'big.bin'), Buffer.alloc(5 * 1024 * 1024 + 1));
    writeFileSync(join(root, 'node_modules', 'native-thing', 'big.bin'), Buffer.alloc(5 * 1024 * 1024 + 1));
    const names = Array.from({ length: 9 }, (_, i) => `n${i}`);
    writeFileSync(join(root, 'src', 'many.js'), `import { ${names.join(', ')} } from 'pad-left-lite';\n`);

    const byName = new Map((await runScan(detectProject(root), { offline: true })).map((e) => [e.name, e]));
    assert.equal(byName.get('native-thing')!.reason, 'native module');
    assert.equal(byName.get('unused-lite')!.status, 'unsupported');
    assert.equal(byName.get('unused-lite')!.reason, 'too large for v1');
    assert.equal(byName.get('pad-left-lite')!.status, 'unsupported');
    assert.equal(byName.get('pad-left-lite')!.reason, 'too many used exports for v1');
  });
});

/** Temp copy of the fixture with extra installed devDependencies (`files` relative to the copy's root). */
async function withToolingFixture(
  extra: { devDependencies: Record<string, string>; packages: Record<string, PackageJson>; files?: Record<string, string>; pkgFields?: Record<string, unknown> },
  fn: (byName: Map<string, ScanEntry>) => void,
): Promise<void> {
  await withTempDir(async (dir) => {
    const root = join(dir, 'app');
    cpSync(fixture, root, { recursive: true });
    const pkg = readJson<PackageJson & Record<string, unknown>>(join(root, 'package.json'));
    writeJson(join(root, 'package.json'), {
      ...pkg, ...extra.pkgFields, devDependencies: { ...pkg.devDependencies, ...extra.devDependencies },
    });
    for (const [name, manifest] of Object.entries(extra.packages)) {
      writeJson(join(root, 'node_modules', ...name.split('/'), 'package.json'), manifest);
    }
    for (const [file, text] of Object.entries(extra.files ?? {})) writeFileSync(join(root, file), text);
    fn(new Map((await runScan(detectProject(root), { offline: true })).map((e) => [e.name, e])));
  });
}

test('R21: types, script CLIs and config-referenced packages are unsupported, not unused', async () => {
  await withToolingFixture({
    devDependencies: { '@types/foo': '1.0.0', 'cli-tool-lite': '1.0.0', 'cfg-plugin-lite': '1.0.0' },
    packages: {
      '@types/foo': { name: '@types/foo', version: '1.0.0' },
      'cli-tool-lite': { name: 'cli-tool-lite', version: '1.0.0', bin: { clt: 'cli.js' } },
      'cfg-plugin-lite': { name: 'cfg-plugin-lite', version: '1.0.0' },
    },
    pkgFields: { scripts: { test: 'node -e "process.exit(0)"', lint: 'clt .' } },
    // Referenced by name, not imported: an import here would be a usage site found by scanUsage.
    files: { 'eslint.config.js': "module.exports = { extends: ['cfg-plugin-lite'] };\n" },
  }, (byName) => {
    assert.deepEqual(pick(byName.get('@types/foo')!), { status: 'unsupported', reason: 'type definitions, not runtime code' });
    assert.deepEqual(pick(byName.get('cli-tool-lite')!), { status: 'unsupported', reason: 'used as a CLI in package.json scripts' });
    assert.deepEqual(pick(byName.get('cfg-plugin-lite')!), { status: 'unsupported', reason: 'referenced from tooling config' });
    assert.deepEqual(pick(byName.get('unused-lite')!), { status: 'unused', reason: 'not imported anywhere — uninstall it, then run your tests (it may be loaded by name at runtime)' });
  });
});

test('R21: string bin, package name in scripts, rc files, tsconfig and package.json tool keys', async () => {
  await withToolingFixture({
    devDependencies: { 'str-bin-lite': '1.0.0', 'named-lite': '1.0.0', 'rc-lite': '1.0.0', 'tscfg-lite': '1.0.0', 'pkgkey-lite': '1.0.0', 'nearby-lite': '1.0.0' },
    packages: {
      'str-bin-lite': { name: 'str-bin-lite', version: '1.0.0', bin: 'cli.js' },
      'named-lite': { name: 'named-lite', version: '1.0.0' },
      'rc-lite': { name: 'rc-lite', version: '1.0.0' },
      'tscfg-lite': { name: 'tscfg-lite', version: '1.0.0' },
      'pkgkey-lite': { name: 'pkgkey-lite', version: '1.0.0' },
      'nearby-lite': { name: 'nearby-lite', version: '1.0.0', bin: { nb: 'x.js' } },
    },
    pkgFields: {
      scripts: { build: 'str-bin-lite --flag && npx named-lite', other: 'nbx run; echo nearby-lite-extra' },
      prettier: { plugins: ['pkgkey-lite'] },
    },
    files: { '.babelrc': '{ "presets": ["rc-lite"] }', 'tsconfig.build.json': '{ "extends": "tscfg-lite/base.json" }' },
  }, (byName) => {
    assert.equal(byName.get('str-bin-lite')!.reason, 'used as a CLI in package.json scripts');
    assert.equal(byName.get('named-lite')!.reason, 'used as a CLI in package.json scripts');
    assert.equal(byName.get('rc-lite')!.reason, 'referenced from tooling config');
    assert.equal(byName.get('tscfg-lite')!.reason, 'referenced from tooling config');
    assert.equal(byName.get('pkgkey-lite')!.reason, 'referenced from tooling config');
    // `nbx` and `nearby-lite-extra` are different words: still unused.
    assert.equal(byName.get('nearby-lite')!.status, 'unused');
  });
});

test('R21: config files below the root and imported packages are not affected', async () => {
  await withToolingFixture({
    devDependencies: { 'deep-lite': '1.0.0' },
    packages: { 'deep-lite': { name: 'deep-lite', version: '1.0.0', bin: { 'deep-cli': 'x.js' } } },
    // Only root-level config files count; `deep-cli-other` is a different word than the bin `deep-cli`.
    files: { 'src/eslint.config.js': "export default 'deep-lite';\n" },
    pkgFields: { scripts: { x: 'pad-left-lite && deep-cli-other' } },
  }, (byName) => {
    assert.equal(byName.get('deep-lite')!.status, 'unused');
    assert.equal(byName.get('pad-left-lite')!.status, 'candidate');
  });
});

test('R22: packages imported only from root tooling config are unsupported', async () => {
  await withToolingFixture({
    devDependencies: { 'cfg-plugin-lite': '1.0.0' },
    packages: { 'cfg-plugin-lite': { name: 'cfg-plugin-lite', version: '1.0.0' } },
    files: {
      'eslint.config.js': "import plugin from 'cfg-plugin-lite';\nimport pad from 'pad-left-lite';\nexport default [plugin, pad];\n",
    },
  }, (byName) => {
    assert.deepEqual(pick(byName.get('cfg-plugin-lite')!), { status: 'unsupported', reason: 'used only by tooling config' });
    // Also imported from src/: real runtime usage, still a candidate.
    assert.deepEqual(pick(byName.get('pad-left-lite')!), { status: 'candidate', reason: null });
  });
});

test('R22: config-named files below the root are ordinary sources', async () => {
  await withToolingFixture({
    devDependencies: { 'cfg-plugin-lite': '1.0.0' },
    packages: { 'cfg-plugin-lite': { name: 'cfg-plugin-lite', version: '1.0.0' } },
    files: { 'src/vite.config.js': "import plugin from 'cfg-plugin-lite';\nexport default plugin;\n" },
  }, (byName) => {
    assert.equal(byName.get('cfg-plugin-lite')!.status, 'candidate');
  });
});

function pick(e: ScanEntry): { status: string; reason: string | null } {
  return { status: e.status, reason: e.reason };
}

test('runScan online counts maintainers through the registry', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    return jsonResponse({ maintainers: [{ name: 'alice' }, { name: url.includes('pad-left') ? 'bob' : 'alice' }] });
  }) as typeof fetch;
  const byName = new Map((await runScan(detectProject(fixture), { offline: false })).map((e) => [e.name, e]));
  assert.equal(byName.get('pad-left-lite')!.maintainers, 2);
  assert.equal(byName.get('is-odd-lite')!.maintainers, 1);
  assert.ok(urls.includes('https://registry.npmjs.org/pad-left-lite/1.0.0'));
  assert.ok(urls.every((u) => u.startsWith('https://registry.npmjs.org/')));
});

test('runScan attaches native alternatives from the replacements snapshot', async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, 'app');
    cpSync(fixture, root, { recursive: true });
    const replacements = join(dir, 'replacements.json');
    writeFileSync(replacements, JSON.stringify({ _source: 'test', 'pad-left-lite': 'Use String.prototype.padStart' }));
    const byName = new Map((await runScan(detectProject(root), { offline: true, replacementsFile: replacements })).map((e) => [e.name, e]));
    assert.equal(byName.get('pad-left-lite')!.nativeAlternative, 'Use String.prototype.padStart');
    assert.equal(byName.get('is-odd-lite')!.nativeAlternative, null);
  });
});

// --- score ----------------------------------------------------------------------------------------

test('score is payoff / effort rounded to 2 decimals', () => {
  // payoff = 2*3 + 204800/102400 + 1*10 + 3 = 21 ; effort = 1 + 2*2 + 3*0.5 = 6.5 ; 21/6.5 = 3.2307...
  assert.equal(score(entry({ exclusivePackages: 2, exclusiveBytes: 204800, installScripts: 1, maintainers: 3,
    exportIds: ['#a', '#b'], usageSites: 3 })), 3.23);
  assert.equal(score(entry({ exclusivePackages: 0, exclusiveBytes: 0, exportIds: [], usageSites: 0 })), 0);
});

test('score grows with exclusivePackages and shrinks with exportIds', () => {
  assert.ok(score(entry({ exclusivePackages: 5 })) > score(entry({ exclusivePackages: 1 })));
  assert.ok(score(entry({ exportIds: ['#a', '#b', '#c'] })) < score(entry({ exportIds: ['#a'] })));
  assert.ok(score(entry({ usageSites: 10 })) < score(entry({ usageSites: 1 })));
  assert.ok(score(entry({ maintainers: 4 })) > score(entry({ maintainers: null })));
});

// --- fetchMaintainers ----------------------------------------------------------------------------

test('fetchMaintainers offline returns null without calling fetch', async () => {
  globalThis.fetch = throwingFetch;
  assert.equal(await fetchMaintainers([node('a')], { offline: true }), null);
});

test('fetchMaintainers counts unique maintainer names and encodes scoped names', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const maintainers = url.includes('/a/') ? [{ name: 'x' }, { name: 'y' }] : [{ name: 'y' }, { name: 'z', email: 'z@z' }];
    return jsonResponse({ name: 'n', maintainers });
  }) as typeof fetch;
  assert.equal(await fetchMaintainers([node('a'), node('@s/b', '2.0.0')], { offline: false }), 3);
  assert.deepEqual(urls.sort(), ['https://registry.npmjs.org/%40s%2Fb/2.0.0', 'https://registry.npmjs.org/a/1.0.0']);
});

test('m8: fetchMaintainers deduplicates nodes by name@version', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return jsonResponse({ maintainers: [{ name: 'alice' }] });
  }) as typeof fetch;
  const dupA = { ...node('a', '1.0.0'), id: 'node_modules/x/node_modules/a' };
  const dupB = { ...node('a', '1.0.0'), id: 'node_modules/y/node_modules/a' };
  const other = { ...node('a', '2.0.0'), id: 'node_modules/z/node_modules/a' };
  assert.equal(await fetchMaintainers([dupA, dupB, other], { offline: false }), 1);
  assert.deepEqual(urls.sort(), [
    'https://registry.npmjs.org/a/1.0.0',
    'https://registry.npmjs.org/a/2.0.0',
  ]);
});

test('fetchMaintainers returns 0 for no nodes without calling fetch', async () => {
  globalThis.fetch = throwingFetch;
  assert.equal(await fetchMaintainers([], { offline: false }), 0);
});

test('fetchMaintainers returns null on any failure', async () => {
  globalThis.fetch = (async (input: string | URL | Request) =>
    (String(input).includes('/b/') ? jsonResponse({ error: 'not found' }, 404) : jsonResponse({ maintainers: [{ name: 'x' }] }))) as typeof fetch;
  assert.equal(await fetchMaintainers([node('a'), node('b')], { offline: false }), null);

  globalThis.fetch = (async () => { throw new TypeError('network down'); }) as typeof fetch;
  assert.equal(await fetchMaintainers([node('a')], { offline: false }), null);

  globalThis.fetch = (async () => jsonResponse({ maintainers: 'nope' })) as typeof fetch;
  assert.equal(await fetchMaintainers([node('a')], { offline: false }), null);

  globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch;
  assert.equal(await fetchMaintainers([node('a')], { offline: false }), null);
});

test('fetchMaintainers counts the publisher of a version published without a maintainers list', async () => {
  // Real registry data: e.g. istanbul-lib-instrument@6.0.3 has `_npmUser` but no `maintainers`.
  globalThis.fetch = (async (input: string | URL | Request) => (String(input).includes('/b/')
    ? jsonResponse({ name: 'b', _npmUser: { name: 'bot', email: 'b@b' } })
    : jsonResponse({ maintainers: [{ name: 'x' }] }))) as typeof fetch;
  assert.equal(await fetchMaintainers([node('a'), node('b')], { offline: false }), 2);

  globalThis.fetch = (async () => jsonResponse({ name: 'c' })) as typeof fetch;
  assert.equal(await fetchMaintainers([node('c')], { offline: false }), null, 'neither list nor publisher');
});

test('fetchMaintainers times out hanging requests', async () => {
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
  })) as typeof fetch;
  const started = Date.now();
  assert.equal(await fetchMaintainers([node('a')], { offline: false, timeoutMs: 50 }), null);
  assert.ok(Date.now() - started < 2000);
});

test('fetchMaintainers limits concurrent requests', async () => {
  let active = 0;
  let peak = 0;
  globalThis.fetch = (async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return jsonResponse({ maintainers: [{ name: 'm' }] });
  }) as typeof fetch;
  const nodes = Array.from({ length: 20 }, (_, i) => node(`p${i}`));
  assert.equal(await fetchMaintainers(nodes, { offline: false, concurrency: 3 }), 1);
  assert.equal(peak, 3);
});

// --- replacements data -----------------------------------------------------------------------------

test('loadReplacements skips underscore keys and non-string values', () => {
  withTempDir((dir) => {
    const file = join(dir, 'r.json');
    writeFileSync(file, JSON.stringify({ _source: 'x', 'is-number': 'Use typeof', bad: 3 }));
    assert.deepEqual(loadReplacements(file), { 'is-number': 'Use typeof' });
  });
});

test('loadReplacements treats a missing or malformed file as no hints', () => {
  withTempDir((dir) => {
    assert.deepEqual(loadReplacements(join(dir, 'missing.json')), {});
    writeFileSync(join(dir, 'bad.json'), '{ nope');
    assert.deepEqual(loadReplacements(join(dir, 'bad.json')), {});
    writeFileSync(join(dir, 'array.json'), '["a"]');
    assert.deepEqual(loadReplacements(join(dir, 'array.json')), {});
  });
});

test('the committed replacements snapshot is loaded by default and has well-known entries', () => {
  const data = loadReplacements();
  assert.ok(Object.keys(data).length > 50);
  for (const name of ['is-number', 'left-pad', 'object-assign']) assert.equal(typeof data[name], 'string', name);
  assert.ok(Object.keys(data).every((k) => !k.startsWith('_')));
});

// --- rendering -------------------------------------------------------------------------------------

test('renderScan prints the table, hints and next step without color', () => {
  const entries: ScanEntry[] = [
    { ...entry({ name: 'pad-left-lite', nativeAlternative: 'Use String.prototype.padStart', exclusiveBytes: 2048 }), score: 1.5 },
    { ...entry({ name: 'unused-lite', status: 'unused', reason: 'not imported anywhere — uninstall it, then run your tests (it may be loaded by name at runtime)', usageSites: 0, exportIds: [] }), score: 0.5 },
    { ...entry({ name: 'native-thing', status: 'unsupported', reason: 'native module', installScripts: 1, maintainers: 2 }), score: 3 },
  ];
  const text = renderScan(entries, { color: false, width: 100 });
  const lines = text.split('\n');
  assert.match(lines[0]!, /^#\s+package\s+kind\s+status\s+removes\(pkgs\)\s+size\s+scripts\s+maint\s+exports\s+score$/);
  assert.match(text, /1\s+pad-left-lite\s+prod\s+candidate\s+1\s+2\.0 KB\s+0\s+-\s+1\s+1\.5/);
  assert.match(text, /pad-left-lite: Use String\.prototype\.padStart/);
  assert.match(text, /native-thing: native module/);
  assert.match(text, /Next: depkill record pad-left-lite/);
  assert.ok(!text.includes('\u001b['));
  for (const line of lines.slice(0, 4)) assert.ok(visibleWidth(line) <= 100, line);
});

test('renderScan truncates long package names to fit the width', () => {
  const long = `@very-long-scope-name/${'x'.repeat(60)}`;
  const text = renderScan([{ ...entry({ name: long }), score: 1 }], { color: false, width: 100 });
  for (const line of text.split('\n').slice(0, 2)) assert.ok(visibleWidth(line) <= 100, line);
  assert.match(text, new RegExp(`Next: depkill record ${long.replace('/', '\\/')}`));
});

test('renderScan handles no candidates and no dependencies', () => {
  const onlyUnused: ScanEntry[] = [{ ...entry({ name: 'u', status: 'unused', reason: 'r', usageSites: 0 }), score: 0 }];
  assert.ok(!renderScan(onlyUnused, { color: false, width: 100 }).includes('Next: depkill record'));
  assert.match(renderScan([], { color: false, width: 100 }), /No dependencies/);
});

test('renderScan colors only when asked', () => {
  const text = renderScan([{ ...entry({ name: 'a' }), score: 1 }], { color: true, width: 100 });
  assert.ok(text.includes('\u001b['));
  for (const line of text.split('\n').slice(0, 2)) assert.ok(visibleWidth(line) <= 100, line);
});

test('formatBytes is human readable', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
});

test('I4 & m9: scan notes shared/examples-only/factory candidates, sorts 0-exclusive after payoff, skips examples in Next, and exempts depkill', async () => {
  const ts = (await import('node:module')).createRequire(import.meta.url)('typescript') as import('../src/types.js').TsModule;
  await withTempDir(async (dir) => {
    const root = join(dir, 'app');
    cpSync(fixture, root, { recursive: true });
    const pkg = readJson<PackageJson & Record<string, unknown>>(join(root, 'package.json'));
    writeJson(join(root, 'package.json'), {
      ...pkg,
      dependencies: { ...pkg.dependencies, 'is-number-lite': '^1.0.0', 'factory-lite': '^1.0.0', 'example-only-lite': '^1.0.0' },
      devDependencies: { ...pkg.devDependencies, depkill: '^0.1.0' },
    });
    writeJson(join(root, 'node_modules', 'depkill', 'package.json'), { name: 'depkill', version: '0.1.0' });
    writeJson(join(root, 'node_modules', 'factory-lite', 'package.json'), { name: 'factory-lite', version: '1.0.0', main: 'index.js', types: 'index.d.ts' });
    writeFileSync(join(root, 'node_modules', 'factory-lite', 'index.js'), 'module.exports = () => () => 1;\n');
    writeFileSync(join(root, 'node_modules', 'factory-lite', 'index.d.ts'), 'export default function make(): () => number;\n');
    writeJson(join(root, 'node_modules', 'example-only-lite', 'package.json'), { name: 'example-only-lite', version: '1.0.0', main: 'index.js' });
    writeFileSync(join(root, 'node_modules', 'example-only-lite', 'index.js'), 'module.exports = (x) => x;\n');
    writeFileSync(join(root, 'src', 'use-extra.js'), "const isNum = require('is-number-lite');\nconst mk = require('factory-lite');\nisNum(1); mk();\n");
    const examplesDir = join(root, 'examples');
    (await import('node:fs')).mkdirSync(examplesDir, { recursive: true });
    writeFileSync(join(examplesDir, 'demo.js'), "const ex = require('example-only-lite');\nex(1);\n");

    const entries = await runScan({ ...detectProject(root), ts }, { offline: true });
    const byName = new Map(entries.map((e) => [e.name, e]));

    assert.equal(byName.has('depkill'), false, 'depkill itself is exempted from scan');

    const shared = byName.get('is-number-lite')!;
    assert.equal(shared.status, 'candidate');
    assert.equal(shared.exclusivePackages, 0);
    assert.match(shared.reason ?? '', /^shared: still required by (is-odd-lite|shared-dev-lite) — removing it saves nothing$/);

    const ex = byName.get('example-only-lite')!;
    assert.equal(ex.status, 'candidate');
    assert.match(ex.reason ?? '', /used only in examples\/tests/);

    const fac = byName.get('factory-lite')!;
    assert.equal(fac.status, 'candidate');
    assert.match(fac.reason ?? '', /factory — likely unsupported/);

    // 0-exclusive candidates come after positive-payoff candidates.
    const candidateNames = entries.filter((e) => e.status === 'candidate').map((e) => e.name);
    assert.equal(candidateNames[candidateNames.length - 1], 'is-number-lite');

    // Next: skips examples-only and 0-exclusive candidates.
    const firstNonExample = entries.find((e) => e.status === 'candidate' && e.exclusivePackages > 0 && !(e.reason ?? '').includes('used only in examples/tests'))!;
    assert.match(renderScan(entries, { color: false, width: 100 }), new RegExp(`Next: depkill record ${firstNonExample.name}`));

    // When all positive-payoff candidates are examples/tests-only, Next falls back to the first positive-payoff candidate.
    const onlyExampleAndShared: ScanEntry[] = [
      { ...entry({ name: 'ex', exclusivePackages: 2, reason: 'used only in examples/tests' }), score: 5 },
      { ...entry({ name: 'sh', exclusivePackages: 0, reason: 'shared: still required by a — removing it saves nothing' }), score: 0 },
    ];
    assert.match(renderScan(onlyExampleAndShared, { color: false, width: 100 }), /Next: depkill record ex/);
  });
});
