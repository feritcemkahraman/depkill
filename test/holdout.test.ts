// R43: holdout input generation and record's runtime snapshot of the original.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateHoldoutInputs, mulberry32, perturbValue } from '../src/holdout/perturb.js';
import { planRuntimeLayout, snapshotRuntime } from '../src/holdout/snapshot.js';
import { detectProject } from '../src/project.js';
import { runCases } from '../src/runner.js';
import type { Case, DepGraph, Encoded, GraphNode } from '../src/types.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const temps: string[] = [];

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function fixtureCopy(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-holdout-')));
  temps.push(dir);
  cpSync(fixture, dir, { recursive: true });
  return dir;
}

const ret = (value: Encoded): Case['outcome'] => ({ kind: 'return', value, argsAfter: [] });
const REAL: Case[] = [
  { id: 'r1', exportId: '#default', source: 'callsite', args: ['5', 3, '0'], outcome: ret('005') },
  { id: 'r2', exportId: '#default', source: 'agent', args: ['ab', 4, '.'], outcome: ret('..ab') },
  { id: 'r3', exportId: '#other', source: 'agent', args: [true, [1, 'x'], { a: 2, b: { $u: 1 } }, { $u: 1 }], outcome: ret(1) },
];
const GENERATED: Case[] = [
  // A tuple one perturbation away from r1: never emitted.
  { id: 'g1', exportId: '#default', source: 'generated', args: ['5', 4, '0'], outcome: ret('0005') },
  { id: 'g2', exportId: '#default', source: 'generated', args: ['5', 2, '0'], outcome: ret('05') },
];
const ALL = [...REAL, ...GENERATED];

/** The positions where two encoded arg lists differ (deep, by JSON). */
function changedArgs(a: Encoded[], b: Encoded[]): number[] {
  return a.flatMap((value, i) => (JSON.stringify(value) === JSON.stringify(b[i]) ? [] : [i]));
}

test('R43 (e): holdout inputs are deterministic per seed and never repeat a recorded args tuple', () => {
  const first = generateHoldoutInputs(REAL, ALL, 42);
  assert.deepEqual(generateHoldoutInputs(REAL, ALL, 42), first, 'same seed, same inputs');
  assert.notDeepEqual(generateHoldoutInputs(REAL, ALL, 43), first, 'another seed draws other inputs');
  assert.equal(first.length, 18, 'min(60, 6 × 3 real cases)');
  assert.deepEqual(first.map((c) => c.id), first.map((_, i) => `holdout-${i + 1}`));

  const recorded = new Set(ALL.map((c) => JSON.stringify(c.args)));
  for (let seed = 0; seed < 200; seed++) {
    const inputs = generateHoldoutInputs(REAL, ALL, seed);
    const keys = inputs.map((c) => `${c.exportId}\0${JSON.stringify(c.args)}`);
    assert.equal(new Set(keys).size, keys.length, `seed ${seed}: duplicates`);
    for (const input of inputs) {
      assert.ok(!recorded.has(JSON.stringify(input.args)), `seed ${seed}: recorded tuple ${JSON.stringify(input.args)}`);
      const base = REAL.find((c) => c.exportId === input.exportId && changedArgs(c.args, input.args).length === 1);
      assert.ok(base, `seed ${seed}: ${JSON.stringify(input.args)} is not one argument away from a real case`);
      const [at] = changedArgs(base.args, input.args);
      const before = base.args[at!]!;
      const after = input.args[at!]!;
      if (typeof before === 'number') {
        assert.ok(Number.isInteger(after) && Math.abs((after as number) - before) >= 1 && Math.abs((after as number) - before) <= 10, `${before} -> ${after}`);
      }
      if (typeof before === 'string') assert.ok(Math.abs((after as string).length - before.length) <= 1);
      // R47: a string of length <= 1 is a "char" parameter: replaced, never inserted into or deleted.
      if (typeof before === 'string' && before.length <= 1) assert.equal((after as string).length, 1, `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
      if (typeof before === 'boolean') assert.equal(after, !before);
      assert.notDeepEqual(after, { $u: 1 }, 'tagged values (undefined) are never perturbed');
      if (at === 3) assert.fail('the undefined argument was perturbed');
    }
  }
  assert.equal(generateHoldoutInputs(REAL.slice(0, 1), ALL, 1).length, 6);
  assert.equal(generateHoldoutInputs(Array.from({ length: 20 }, (_, i) => ({ ...REAL[0]!, id: `x${i}`, args: [`s${i}`, i, '0'] })), [], 1).length, 60);
  assert.deepEqual(generateHoldoutInputs([{ ...REAL[0]!, args: [{ $u: 1 }, null] }], [], 1), [], 'nothing perturbable');
  assert.deepEqual(generateHoldoutInputs([{ ...REAL[0]!, args: [''] }], [], 1), [], 'R47: an empty string is a char parameter with nothing to replace');
});

test('R43: perturbValue changes exactly one leaf of arrays and plain objects', () => {
  const rng = mulberry32(5);
  for (let i = 0; i < 100; i++) {
    const array = perturbValue(rng, [1, { $u: 1 }, 'ab']) as Encoded[];
    assert.deepEqual(array[1], { $u: 1 });
    assert.equal([array[0] !== 1, array[2] !== 'ab'].filter(Boolean).length, 1);
    const object = perturbValue(rng, { $obj: { $key: 'v', n: 1 } }) as { $obj: Record<string, Encoded> };
    assert.equal(Object.keys(object.$obj).length, 2);
    assert.equal([object.$obj.$key !== 'v', object.$obj.n !== 1].filter(Boolean).length, 1);
    const described = perturbValue(rng, {
      $obj: { a: 1, b: 'hi' },
      $desc: { a: { e: false, w: true, c: true } },
      $nullproto: 1,
    }) as { $obj: Record<string, Encoded>; $desc?: Encoded; $nullproto?: Encoded };
    assert.deepEqual(described.$desc, { a: { e: false, w: true, c: true } });
    assert.equal(described.$nullproto, 1);
    assert.equal([described.$obj.a !== 1, described.$obj.b !== 'hi'].filter(Boolean).length, 1);
    const char = perturbValue(rng, '0') as string;
    assert.equal(char.length, 1);
    assert.notEqual(char, '0');
    assert.notEqual(perturbValue(rng, 'ab'), 'ab');
  }
});

function node(id: string, name: string, version: string, deps: string[] = []): GraphNode {
  return { id, name, version, dir: `/x/${id}`, sizeBytes: 10, hasInstallScript: false, isNative: false, deps };
}

test('R43: runtime layout is flat by name and nests a conflicting version under its dependent', () => {
  // a -> b@1, c; c -> b@2 (installed nested under c), a -> @s/d -> a (cycle).
  const nodes = [
    node('node_modules/a', 'a', '1.0.0', ['node_modules/b', 'node_modules/c', 'node_modules/@s/d']),
    node('node_modules/b', 'b', '1.0.0'),
    node('node_modules/c', 'c', '1.0.0', ['node_modules/c/node_modules/b']),
    node('node_modules/c/node_modules/b', 'b', '2.0.0'),
    node('node_modules/@s/d', '@s/d', '1.0.0', ['node_modules/a']),
  ];
  const graph: DepGraph = { nodes: new Map(nodes.map((n) => [n.id, n])), direct: { prod: new Map([['a', 'node_modules/a']]), dev: new Map() } };
  const layout = planRuntimeLayout(graph, nodes[0]!).map(([dir, n]) => `${dir}=${n.version}`);
  assert.deepEqual(layout, ['node_modules/a=1.0.0', 'node_modules/b=1.0.0', 'node_modules/c=1.0.0', 'node_modules/@s/d=1.0.0', 'node_modules/c/node_modules/b=2.0.0']);
});

test('R43: record snapshot of the original and its closure runs after the package is uninstalled', async () => {
  const root = fixtureCopy();
  const project = detectProject(root);
  const dest = join(root, '.depkill', 'is-odd-lite', 'runtime');
  assert.deepEqual(snapshotRuntime(project, 'is-odd-lite', dest), { available: true });
  assert.deepEqual(readdirSync(join(dest, 'node_modules')).sort(), ['is-number-lite', 'is-odd-lite']);
  assert.ok(existsSync(join(dest, 'package.json')));

  for (const name of ['is-odd-lite', 'is-number-lite']) rmSync(join(root, 'node_modules', name), { recursive: true, force: true });
  const [odd, bad] = await runCases({ kind: 'package', name: 'is-odd-lite', resolveFrom: dest }, [
    { id: 'a', exportId: '#default', source: 'generated', args: [3] },
    { id: 'b', exportId: '#default', source: 'generated', args: ['x'] },
  ], { cwd: root });
  assert.deepEqual(odd!.outcome, { kind: 'return', value: true, argsAfter: [3] });
  assert.equal(bad!.outcome.kind, 'throw');
});

test('R43: no snapshot for a native closure or one over the size cap', () => {
  const root = fixtureCopy();
  const project = detectProject(root);
  const native = snapshotRuntime(project, 'native-thing', join(root, 'native-runtime'));
  assert.equal(native.available, false);
  assert.match((native as { reason: string }).reason, /native addon in the dependency closure \(native-thing@1\.0\.0\)/);
  assert.ok(!existsSync(join(root, 'native-runtime')));

  const big = snapshotRuntime(project, 'is-odd-lite', join(root, 'big-runtime'), 10);
  assert.equal(big.available, false);
  assert.match((big as { reason: string }).reason, /dependency closure is .* MB \(limit .* MB\)/);
  assert.ok(!existsSync(join(root, 'big-runtime')));
});
