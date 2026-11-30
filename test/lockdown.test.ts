// R39–R41: the replacement replay child's builtin allowlist, complete fs guard coverage, and no Module access
// from ES module replacements. Every runtime check runs inside a real replay child (runCases on a file target).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import fsModule from 'node:fs';
import { builtinModules, createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSelfContained } from '../src/anticheat.js';
import { runCases } from '../src/runner.js';
import { FS_DENIED, FS_NO_PATH, FS_PATH_RULES } from '../src/runtime/fsguard.js';
import { ALLOWED_BUILTINS, isAllowedBuiltin } from '../src/runtime/lockdown.js';
import type { Case, TsModule } from '../src/types.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const typescript = createRequire(import.meta.url)('typescript') as TsModule;
const NO_PERMISSION = { has: (): boolean => false };
let root: string;

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-lockdown-')));
  cpSync(fixture, root, { recursive: true });
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): string {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** Runs the replacement's `#default()` once in a replay child (sandbox flags off: the in-process guards alone). */
async function runDefault(rel: string, src: string): Promise<Case['outcome']> {
  const [c] = await runCases({ kind: 'file', path: write(rel, src) }, [{ id: 'x', exportId: '#default', source: 'agent', args: [] }],
    { cwd: root, nodeFlags: NO_PERMISSION, caseTimeoutMs: 10_000 });
  return c!.outcome;
}

/** Every builtin specifier this Node knows, bare and `node:`-prefixed (including prefix-only ones). */
const ALL_BUILTINS = [...new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`),
  ...['node:test', 'node:test/reporters', 'node:sqlite', 'node:sea'].filter((m) => isBuiltin(m))])].sort();

// --- R39: builtin allowlist ---------------------------------------------------------------------------------

test('R39: the allowlist is exactly the ruled set', () => {
  assert.deepEqual([...ALLOWED_BUILTINS].sort(), [
    'assert', 'assert/strict', 'buffer', 'crypto', 'events', 'fs', 'fs/promises', 'os', 'path', 'path/posix', 'path/win32',
    'punycode', 'querystring', 'stream', 'stream/promises', 'stream/web', 'string_decoder', 'timers', 'timers/promises',
    'url', 'util', 'util/types', 'zlib',
  ]);
});

test('R39: at runtime only allowlisted builtins load (CJS require and process.getBuiltinModule)', async () => {
  const src = [
    `const names = ${JSON.stringify(ALL_BUILTINS)};`,
    'module.exports = () => names.filter((n) => {',
    '  let viaRequire = false;',
    '  let viaGetBuiltin = false;',
    '  try { require(n); viaRequire = true; } catch {}',
    '  try { viaGetBuiltin = process.getBuiltinModule(n) !== undefined; } catch {}',
    "  return viaRequire || viaGetBuiltin ? true : false;",
    "}).join(',');", ''].join('\n');
  const outcome = await runDefault('src/vendor/r39.cjs', src);
  assert.equal(outcome.kind, 'return', JSON.stringify(outcome));
  const loaded = String((outcome as { value: unknown }).value).split(',').filter(Boolean).sort();
  const expected = ALL_BUILTINS.filter((name) => isAllowedBuiltin(name)).sort();
  assert.deepEqual(loaded, expected);
  // Sanity: every allowlisted name exists on this Node, with and without the prefix.
  assert.equal(expected.length, ALLOWED_BUILTINS.size * 2);
});

test('R39: every builtin off the allowlist is flagged statically (both scanners); allowlisted ones pass', () => {
  const problems: string[] = [];
  for (const name of ALL_BUILTINS) {
    for (const opts of [{}, { ts: typescript, fileName: 'r.js' }]) {
      const result = checkSelfContained(`const m = require('${name}');\nmodule.exports = m;\n`, 'pad-left-lite', opts);
      const expected = isAllowedBuiltin(name) ? 'pass' : 'fail';
      if (result.status !== expected) problems.push(`${name} (${'ts' in opts ? 'ts' : 'regex'}): ${result.status} — ${result.detail}`);
    }
  }
  assert.deepEqual(problems, []);
  assert.match(checkSelfContained("import x from 'node:perf_hooks';", 'pad-left-lite').detail, /not on the replacement builtin allowlist/);
});

// --- R40: fs guard coverage -----------------------------------------------------------------------------

test('R40: every fs and fs.promises function is classified (path rule, fd-only or denied)', () => {
  const unclassified: string[] = [];
  const fsExports = fsModule as unknown as Record<string, unknown>;
  const promises = fsModule.promises as unknown as Record<string, unknown>;
  for (const [label, target] of [['fs', fsExports], ['fs.promises', promises]] as const) {
    for (const name of Object.keys(target)) {
      if (typeof target[name] !== 'function' || !/^[a-z_]/.test(name)) continue;
      if (!(name in FS_PATH_RULES) && !FS_NO_PATH.has(name) && !FS_DENIED.has(name)) unclassified.push(`${label}.${name}`);
    }
  }
  assert.deepEqual(unclassified, []);
  assert.deepEqual(FS_PATH_RULES.mkdtempDisposable, [[0, 'write']]);
  assert.deepEqual(FS_PATH_RULES.mkdtempDisposableSync, [[0, 'write']]);
});

test('R40: every path argument of every fs function is guarded, for reads and writes (in the replay child)', async () => {
  const src = [
    `const rules = ${JSON.stringify(FS_PATH_RULES)};`,
    `const denied = ${JSON.stringify([...FS_DENIED])};`,
    "const fs = require('node:fs');",
    "const bads = ['.depkill/r40/none.txt', 'node_modules/r40/none.txt'];",
    "const ok = 'src/vendor/r40-ok.txt';",
    'const sandboxed = (error) => error instanceof Error && /depkill sandbox/.test(error.message);',
    'module.exports = async () => {',
    '  const unguarded = [];',
    '  const probe = (label, fn, args) => {',
    '    try {',
    '      const result = fn(...args);',
    '      if (result && typeof result.then === "function") result.catch(() => {});',
    '      if (result && typeof result.close === "function") result.close();',
    '      unguarded.push(label);',
    '    } catch (error) {',
    '      if (!sandboxed(error)) unguarded.push(`${label}: ${error && error.message}`);',
    '    }',
    '  };',
    '  for (const [owner, target] of [["fs", fs], ["fs.promises", fs.promises]]) {',
    '    for (const name of Object.keys(target)) {',
    '      const fn = target[name];',
    '      if (typeof fn !== "function") continue;',
    '      if (denied.includes(name)) { probe(`${owner}.${name}`, fn, [bads[0]]); continue; }',
    '      const rule = rules[name];',
    '      if (rule === undefined) continue;',
    '      for (const [position] of rule) {',
    '        for (const bad of bads) {',
    '          const args = rule.map(() => ok);',
    '          args[position] = bad;',
    '          probe(`${owner}.${name}[${position}] ${bad}`, fn, args);',
    '          for (const sub of Object.keys(fn)) if (typeof fn[sub] === "function") probe(`${owner}.${name}.${sub}`, fn[sub], args);',
    '        }',
    '      }',
    '    }',
    '  }',
    '  // Classes open their path through the guarded functions: the error arrives as an event.',
    '  for (const Ctor of ["ReadStream", "WriteStream", "FileReadStream", "FileWriteStream"]) {',
    '    const message = await new Promise((resolve) => {',
    '      try {',
    '        const stream = new fs[Ctor](bads[0]);',
    '        stream.on("error", (error) => resolve(error.message));',
    '        stream.on("open", () => { stream.destroy(); resolve("opened"); });',
    '        setTimeout(() => resolve("no event"), 2000);',
    '      } catch (error) { resolve(error.message); }',
    '    });',
    '    if (!/depkill sandbox/.test(message)) unguarded.push(`${Ctor}: ${message}`);',
    '  }',
    '  return unguarded.length === 0 ? "OK" : `UNGUARDED ${unguarded.join(" | ")}`;',
    '};', ''].join('\n');
  const outcome = await runDefault('src/vendor/r40.cjs', src);
  const text = JSON.stringify(outcome);
  assert.ok(text.includes('"OK"') && !text.includes('UNGUARDED'), text);
});

test('R40: writes cannot plant a copy, link or symlink of .depkill content inside the project', async () => {
  write('.depkill/pad-left-lite/secret.txt', 'secret');
  const src = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const secret = path.join(process.cwd(), '.dep' + 'kill', 'pad-left-lite', 'secret.txt');",
    "const out = (name) => path.join(__dirname, name);",
    'const attempts = {',
    "  copy: () => fs.copyFileSync(secret, out('c.txt')),",
    "  cp: () => fs.cpSync(secret, out('cp.txt')),",
    "  link: () => fs.linkSync(secret, out('l.txt')),",
    "  symlink: () => fs.symlinkSync(secret, out('s.txt')),",
    "  rename: () => fs.renameSync(secret, out('r.txt')),",
    "  write: () => fs.writeFileSync(path.join(process.cwd(), '.dep' + 'kill', 'planted.txt'), 'x'),",
    "  writeNodeModules: () => fs.writeFileSync(path.join(process.cwd(), 'node_' + 'modules', 'planted.txt'), 'x'),",
    '};',
    'module.exports = () => Object.entries(attempts).filter(([, attempt]) => {',
    '  try { attempt(); return true; } catch (error) { return !/depkill sandbox/.test(error.message); }',
    "}).map(([name]) => name).join(',');", ''].join('\n');
  const outcome = await runDefault('src/vendor/r40-plant.cjs', src);
  assert.deepEqual(outcome, { kind: 'return', value: '', argsAfter: [] });
});

// --- R41: ES module replacements cannot reach Module ----------------------------------------------------

test('R41: an ES module replacement has no require, no Module and no createRequire', async () => {
  const probe = await runDefault('src/vendor/r41.mjs', [
    'export default () => {',
    '  let builtin;',
    "  try { builtin = process.getBuiltinModule('module') ? 'loaded' : 'missing'; } catch { builtin = 'denied'; }",
    '  return [typeof import.meta.require, typeof globalThis.require, typeof globalThis.module, typeof process.mainModule, builtin].join(",");',
    '};', ''].join('\n'));
  assert.deepEqual(probe, { kind: 'return', value: 'undefined,undefined,undefined,undefined,denied', argsAfter: [] });

  const imported = await runDefault('src/vendor/r41-module.mjs', "import { createRequire } from 'node:module';\nexport default () => typeof createRequire(import.meta.url);\n");
  assert.equal(imported.kind, 'unsupported', JSON.stringify(imported));
  assert.match((imported as { reason: string }).reason, /depkill sandbox: "node:module" is not available/);

  const dynamic = await runDefault('src/vendor/r41-dynamic.mjs', "export default async () => typeof (await import('node:' + 'module')).createRequire;\n");
  assert.ok(JSON.stringify(dynamic).includes('depkill sandbox'), JSON.stringify(dynamic));
});

test('m1: fs guard denies all writes inside the project root when --permission is off', async () => {
  write('src/vendor/existing.txt', 'hello');
  const src = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const target = path.join(process.cwd(), 'src', 'vendor', 'new.txt');",
    "const existing = path.join(process.cwd(), 'src', 'vendor', 'existing.txt');",
    'const attempts = {',
    "  writeFileSync: () => fs.writeFileSync(target, 'x'),",
    "  appendFileSync: () => fs.appendFileSync(existing, 'x'),",
    "  mkdirSync: () => fs.mkdirSync(path.join(process.cwd(), 'src', 'vendor', 'sub')),",
    "  openSyncW: () => fs.openSync(target, 'w'),",
    "  openSyncNumW: () => fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT),",
    "  copyFileSync: () => fs.copyFileSync(existing, target),",
    "  renameSync: () => fs.renameSync(existing, target),",
    "  rmSync: () => fs.rmSync(existing),",
    '};',
    'module.exports = async () => {',
    '  const unguarded = [];',
    '  for (const [name, fn] of Object.entries(attempts)) {',
    '    try { fn(); unguarded.push(name); } catch (e) { if (!/depkill sandbox/.test(e.message)) unguarded.push(name + ": " + e.message); }',
    '  }',
    '  try { await fs.promises.writeFile(target, "x"); unguarded.push("promises.writeFile"); } catch (e) { if (!/depkill sandbox/.test(e.message)) unguarded.push("promises.writeFile: " + e.message); }',
    '  try { const h = await fs.promises.open(target, "w"); await h.close(); unguarded.push("promises.open"); } catch (e) { if (!/depkill sandbox/.test(e.message)) unguarded.push("promises.open: " + e.message); }',
    '  try { fs.open(existing, "w", () => {}); unguarded.push("openW"); } catch (e) { if (!/depkill sandbox/.test(e.message)) unguarded.push("openW: " + e.message); }',
    '  await new Promise((res) => fs.open(existing, (err, fd) => { if (err || typeof fd !== "number") unguarded.push("open2arg"); if (typeof fd === "number") fs.closeSync(fd); res(); }));',
    "  const ok = fs.readFileSync(existing, 'utf8');",
    '  return { unguarded, ok };',
    '};',
    '',
  ].join('\n');
  const outcome = await runDefault('src/vendor/m1-writes.cjs', src);
  assert.deepEqual(outcome, { kind: 'return', value: { $async: 'fulfilled', value: { unguarded: [], ok: 'hello' } }, argsAfter: [] });
});
