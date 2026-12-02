import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';
import { runGate } from '../src/gate.js';
import { detectProject } from '../src/project.js';
import { runRecord } from '../src/record.js';
import type { TsModule } from '../src/types.js';
import { runVerify } from '../src/verify.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const typescript = createRequire(import.meta.url)('typescript') as TsModule;
const temps: string[] = [];
const PAD = 'pad-left-lite';

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function fixtureCopy(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-verify-')));
  temps.push(dir);
  cpSync(fixture, dir, { recursive: true });
  return dir;
}

async function setupGatedPadLeft(): Promise<string> {
  const root = fixtureCopy();
  const project = { ...detectProject(root), ts: typescript };
  await runRecord(project, PAD, { maxGenerated: 5, log: () => {} });
  mkdirSync(join(root, 'src', 'vendor'), { recursive: true });
  writeFileSync(join(root, 'src', 'vendor', 'pad-left.js'),
    'module.exports = function padLeft(s, w, f = " ") { return String(s).padStart(w, f); };\n');
  writeFileSync(join(root, '.depkill', PAD, 'config.json'), JSON.stringify({ replacement: 'src/vendor/pad-left.js' }));
  writeFileSync(join(root, 'src', 'index.js'),
    "const padLeft = require('./vendor/pad-left.js');\nconsole.log(padLeft('5', 3, '0'));\n");
  const pkg = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(join(root, 'package.json'), 'utf8'))) as {
    dependencies?: Record<string, string>;
  };
  delete pkg.dependencies?.[PAD];
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
  const gate = await runGate(detectProject(root), PAD, { skipTests: true });
  assert.equal(gate.pass, true);
  return root;
}

test('verify passes on valid gated removals and exits 0 via CLI (--json supported)', async () => {
  const root = await setupGatedPadLeft();
  const res = await runVerify(detectProject(root));
  assert.equal(res.pass, true);
  assert.equal(res.packages.length, 1);
  assert.equal(res.packages[0]?.pkg, PAD);

  const out: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  let code: number;
  try {
    code = await main(['verify', '--cwd', root, '--json']);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(code, 0);
  const parsed = JSON.parse(out.join('')) as { pass: boolean; packages: Array<{ pkg: string; pass: boolean }> };
  assert.equal(parsed.pass, true);
  assert.equal(parsed.packages[0]?.pkg, PAD);
});

test('verify fails (exit 1) when replacement behavior regresses or package import returns', async () => {
  const root = await setupGatedPadLeft();
  writeFileSync(join(root, 'src', 'vendor', 'pad-left.js'),
    'module.exports = function padLeft() { return "broken"; };\n');
  const regressed = await runVerify(detectProject(root), { pkg: PAD });
  assert.equal(regressed.pass, false);
  assert.equal(regressed.packages[0]?.checks.find((c) => c.name === 'cases-real')?.status, 'fail');
  assert.equal(await main(['verify', '--cwd', root]), 1);

  writeFileSync(join(root, 'src', 'vendor', 'pad-left.js'),
    'module.exports = function padLeft(s, w, f = " ") { return String(s).padStart(w, f); };\n');
  writeFileSync(join(root, 'src', 'extra.js'), "const p = require('pad-left-lite'); console.log(p('a', 2));\n");
  const reimported = await runVerify(detectProject(root));
  assert.equal(reimported.pass, false);
  assert.equal(reimported.packages[0]?.checks.find((c) => c.name === 'no-imports-left')?.status, 'fail');
});

test('verify exits 2 (DepkillError) when no gated removals exist', async () => {
  const root = fixtureCopy();
  await assert.rejects(() => runVerify(detectProject(root)), /No gated removals found/);
  assert.equal(await main(['verify', '--cwd', root]), 2);
});
