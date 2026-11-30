import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DepkillError } from '../src/types.js';
import { dirSize, pkgSafe, readJson, stateDir, writeJson } from '../src/util/fs.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'depkill-fs-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('pkgSafe replaces scope slashes', () => {
  assert.equal(pkgSafe('left-pad'), 'left-pad');
  assert.equal(pkgSafe('@scope/name'), '@scope__name');
  assert.equal(pkgSafe('@scope/x'), '@scope__x');
  assert.equal(pkgSafe('JSONStream'), 'JSONStream');
});

test('pkgSafe rejects names that could escape the state directory', () => {
  for (const bad of ['', '.', '..', '..\\x', '@a/../b', 'a\\b', '../x', '@a/b/c', 'a b']) {
    assert.throws(
      () => pkgSafe(bad),
      (e: unknown) => e instanceof DepkillError && e.exitCode === 2,
      `expected pkgSafe(${JSON.stringify(bad)}) to throw`,
    );
  }
  assert.throws(() => stateDir('root', '..'), DepkillError);
});

test('stateDir builds the .depkill path with node:path', () => {
  const root = join('proj', 'root');
  assert.equal(stateDir(root), join(root, '.depkill'));
  assert.equal(stateDir(root, '@a/b'), join(root, '.depkill', '@a__b'));
});

test('writeJson creates parent dirs and writes 2-space JSON with trailing newline', () => {
  withTempDir((dir) => {
    const file = join(dir, 'nested', 'deeper', 'x.json');
    writeJson(file, { a: [1] });
    assert.equal(readFileSync(file, 'utf8'), '{\n  "a": [\n    1\n  ]\n}\n');
    assert.deepEqual(readJson<{ a: number[] }>(file), { a: [1] });
  });
});

test('readJson tolerates a UTF-8 BOM and reports the path on bad JSON', () => {
  withTempDir((dir) => {
    const bom = join(dir, 'bom.json');
    writeFileSync(bom, '\uFEFF{"ok":true}');
    assert.deepEqual(readJson(bom), { ok: true });
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{nope');
    assert.throws(() => readJson(bad), (e: Error) => e.message.includes(bad));
  });
});

test('dirSize sums file sizes recursively and honours skip', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'a.txt'), 'abc');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b.txt'), 'defg');
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'c.txt'), '12345');
    assert.equal(dirSize(dir), 12);
    assert.equal(dirSize(dir, (name) => name === 'node_modules'), 7);
    assert.equal(dirSize(join(dir, 'missing')), 0);
  });
});
