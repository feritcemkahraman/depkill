import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface Manifest {
  dependencies?: Record<string, string>;
  engines: { node: string };
  bin: { depkill: string };
  type: string;
  license: string;
}

const manifestPath = fileURLToPath(new URL('../../package.json', import.meta.url));
const pkg = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;

test('package has zero runtime dependencies', () => {
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
});

test('package declares engines, bin, module type and license', () => {
  assert.equal(pkg.engines.node, '>=20');
  assert.equal(pkg.bin.depkill, 'dist/src/cli.js');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
});

test('published files include everything the runtime loads via import.meta.url', () => {
  const files = (pkg as unknown as { files: string[] }).files;
  // dist/src covers dist/src/runtime/*.js (child, agent-inputs); data: module-replacements.json; skills: init.
  assert.deepEqual(files, ['dist/src', 'skills', 'data', 'README.md', 'LICENSE']);
});
