import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { detectDrift, evidenceLine, formatCardBytes, renderBadge, renderCard, renderReport, runCard, stillInstalledVia, type CardInput, type CardOptions } from '../src/card.js';
import { main } from '../src/cli.js';
import { computeGateFingerprint } from '../src/gate.js';
import type { MeasuredInstall } from '../src/measure.js';
import { detectProject } from '../src/project.js';
import { DepkillError, type Case, type DepGraph, type GateCheck, type GateResult, type GraphNode, type Measurement } from '../src/types.js';
import { pkgSafe, readJson, writeJson } from '../src/util/fs.js';

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const BEFORE: Measurement = { packages: 120, prodPackages: 80, bytes: 52428800, prodBytes: 20971520, installScripts: 3, maintainers: 40 };
const AFTER: Measurement = { packages: 97, prodPackages: 60, bytes: 31457280, prodBytes: 10485760, installScripts: 1, maintainers: 31 };

function input(overrides: Partial<CardInput> = {}): CardInput {
  return {
    before: BEFORE, after: AFTER,
    removed: [{ name: 'left-pad', stillInstalledVia: null }, { name: 'is-number', stillInstalledVia: 'jest' }],
    realCases: 214, generatedCases: 600, holdoutCases: 60, acceptedMismatches: 0, sandboxed: true, testsSkipped: false, holdoutSkipped: false,
    projectName: 'demo-app', ungatedRemovals: [],
    ...overrides,
  };
}

/** Text content of an SVG: everything outside tags, entities still escaped. */
function textOf(svg: string): string {
  return svg.replace(/<[^>]*>/g, '');
}

// --- rendering ----------------------------------------------------------------------------------------

test('renderCard shows measured before/after numbers, removed packages and the evidence', () => {
  const svg = renderCard(input());
  assert.ok(svg.startsWith('<svg'), svg.slice(0, 40));
  assert.match(svg, /width="1200" height="675"/);
  assert.match(svg, /viewBox="0 0 1200 675"/);
  for (const text of ['depkill', 'Removed 2 dependencies', '120 → 97', '−23', '50 MB → 30 MB', '−20 MB', '3 → 1', '−2', '40 → 31', '−9',
    'packages', 'node_modules', 'install scripts', 'maintainers you trust', 'left-pad', 'is-number', 'still via jest', '214 real-usage cases', 'npx depkill', 'demo-app']) {
    assert.ok(svg.includes(text), `missing ${text}`);
  }
  assert.equal(svg.match(/still via/g)?.length, 2, 'only is-number (in the list and in <desc>) is still installed');
  assert.ok(!svg.includes('  still via'), 'the gap before "still via" is a dx, not spaces');
  assert.match(svg, /<tspan dx="\d+" fill="[^"]+">still via jest<\/tspan>/);
  assert.ok(!svg.includes('without a depkill gate'), 'no caveat when every removal was gated');
});

test('R50: un-gated removals get a caveat on the card and a list in the report', () => {
  const one = input({ ungatedRemovals: ['b-pkg'] });
  assert.ok(renderCard(one).includes('Totals also include 1 removal without a depkill gate: b-pkg'));
  const many = input({ ungatedRemovals: ['a1', 'a2', 'a3', 'a4', 'a5'] });
  const svg = renderCard(many);
  assert.ok(svg.includes('Totals also include 5 removals without a depkill gate: a1, a2, a3 and 2 more'), svg);
  assert.ok(svg.includes('Removed 2 dependencies'), 'the headline counts gated removals only');
  const md = renderReport(many);
  assert.match(md, /Totals also include 5 removals without a depkill gate/);
  assert.match(md, /Removed without a depkill gate \(included in the totals\):\n\n- `a1`\n- `a2`\n- `a3`\n- `a4`\n- `a5`\n/);
  assert.ok(!renderReport(input()).includes('without a depkill gate'));
});

test('renderCard is self-contained, accessible and escapes every text', () => {
  const svg = renderCard(input({ projectName: '<x>&', removed: [{ name: '<b>"pkg"', stillInstalledVia: "a'&b" }] }));
  assert.ok(svg.includes('&lt;x&gt;&amp;'));
  assert.ok(!svg.includes('<x>'));
  assert.ok(!svg.includes('<b>'));
  assert.ok(svg.includes('&lt;b&gt;&quot;pkg&quot;'));
  assert.ok(svg.includes('still via a&apos;&amp;b'));
  const text = textOf(svg);
  assert.ok(!text.includes('<') && !text.includes('>'), 'no unescaped < or > in text content');
  assert.ok(!/&(?!(lt|gt|amp|quot|apos);)/.test(text), 'every & starts an entity');
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const withoutNamespace = svg.replace('xmlns="http://www.w3.org/2000/svg"', '');
  for (const banned of ['<script', '<foreignObject', 'href', 'url(', '@import', '<image', '<style', 'http:', 'https:', 'data:']) {
    assert.ok(!withoutNamespace.includes(banned), `contains ${banned}`);
  }
  assert.match(svg, /<title id="[^"]+">[^<]+<\/title>/);
  assert.match(svg, /<desc id="[^"]+">[^<]+<\/desc>/);
  assert.match(svg, /role="img"/);
  assert.match(svg, /font-family="[^"]*system-ui/);
  assert.ok(svg.trimEnd().endsWith('</svg>'));
  const open = (svg.match(/<(text|tspan|g|rect|title|desc)\b[^>]*[^/]>/g) ?? []).length;
  const close = (svg.match(/<\/(text|tspan|g|rect|title|desc)>/g) ?? []).length;
  assert.equal(open, close, 'balanced elements');
});

test('renderCard strips characters XML cannot carry', () => {
  const svg = renderCard(input({ projectName: 'a\u0000b\u001bc' }));
  assert.ok(svg.includes('abc'));
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(svg));
});

test('the maintainers block is omitted when maintainers were not measured', () => {
  assert.ok(!renderCard(input({ before: { ...BEFORE, maintainers: null } })).includes('maintainers you trust'));
  assert.ok(!renderCard(input({ after: { ...AFTER, maintainers: null } })).includes('maintainers you trust'));
  assert.ok(!renderReport(input({ after: { ...AFTER, maintainers: null } })).includes('| maintainers you trust | 40 |'));
});

test('R36: the evidence line names every kind of evidence and every caveat', () => {
  const base = 'Proven by 214 real-usage cases + 600 generated + 60 fresh holdout cases · gate passed';
  assert.equal(evidenceLine(input()), base);
  assert.equal(evidenceLine(input({ acceptedMismatches: 2 })), `${base} · 2 accepted mismatches`);
  assert.equal(evidenceLine(input({ acceptedMismatches: 1 })), `${base} · 1 accepted mismatch`);
  assert.equal(evidenceLine(input({ sandboxed: false })), `${base} · unsandboxed run`);
  assert.equal(evidenceLine(input({ acceptedMismatches: 3, sandboxed: false })), `${base} · 3 accepted mismatches · unsandboxed run`);
  assert.equal(evidenceLine(input({ testsSkipped: true })), `${base} · tests skipped`);
  assert.equal(evidenceLine(input({ holdoutSkipped: true })), `${base} · holdout skipped`);
  assert.equal(evidenceLine(input({ typecheckSkipped: true })), `${base} · typecheck skipped`);
  assert.equal(evidenceLine(input({ sandboxed: false, testsSkipped: true, holdoutSkipped: true, typecheckSkipped: true })), `${base} · unsandboxed run · tests skipped · holdout skipped · typecheck skipped`);
  assert.equal(
    evidenceLine(input({ realCases: 10, callsiteCases: 3, agentCases: 7, generatedCases: 20, holdoutCases: 15 })),
    'Proven by 10 real-usage cases (3 call-site, 7 agent-written) + 20 generated + 15 fresh holdout cases · gate passed',
  );
  for (const variant of [input(), input({ acceptedMismatches: 2, sandboxed: false })]) {
    assert.ok(renderCard(variant).includes(evidenceLine(variant)), 'the card carries the evidence line verbatim');
    assert.ok(renderReport(variant).includes(evidenceLine(variant)), 'the report carries the evidence line verbatim');
  }
  assert.ok(!renderCard(input()).includes('unsandboxed'));
  assert.ok(!renderCard(input()).includes('accepted'));
});

test('formatCardBytes: MB with one decimal below 10 MB, whole MB above, KB below 1 MB', () => {
  assert.equal(formatCardBytes(52428800), '50 MB');
  assert.equal(formatCardBytes(1572864), '1.5 MB');
  assert.equal(formatCardBytes(31457280), '30 MB');
  assert.equal(formatCardBytes(1048576), '1.0 MB');
  assert.equal(formatCardBytes(10 * 1048576 - 1000), '10 MB', 'rounding up to 10 drops the decimal');
  assert.equal(formatCardBytes(512000), '500 KB');
  assert.equal(formatCardBytes(1536), '1.5 KB');
  assert.equal(formatCardBytes(500), '500 B');
  assert.equal(formatCardBytes(0), '0 B');
  assert.equal(formatCardBytes(3 * 1024 ** 3), '3.0 GB');
});

test('node_modules sizes are not rounded apart when the change is smaller than the display step', () => {
  // express run: 43.51 MiB → 43.45 MiB was shown as "44 MB → 43 MB (−57 KB)"
  const svg = renderCard(input({ before: { ...BEFORE, bytes: 45623563, prodBytes: 2212475 }, after: { ...AFTER, bytes: 45565616, prodBytes: 2154528 } }));
  assert.ok(svg.includes('43.5 MB → 43.5 MB'), textOf(svg));
  assert.ok(svg.includes('−57 KB'));
  assert.ok(!svg.includes('44 MB → 43 MB'));
  const report = renderReport(input({ before: { ...BEFORE, prodBytes: 1205000 }, after: { ...AFTER, prodBytes: 1210000 } }));
  assert.match(report, /\| production node_modules \| 1\.15 MB \| 1\.15 MB \| \+4\.9 KB \|/, report);
  assert.ok(renderCard(input()).includes('50 MB → 30 MB'), 'large changes keep the short form');
});

test('deltas: growth shows +, no change shows ±0', () => {
  const svg = renderCard(input({ after: { ...AFTER, packages: 125, installScripts: 3 } }));
  assert.ok(svg.includes('120 → 125'));
  assert.ok(svg.includes('+5'));
  assert.ok(svg.includes('3 → 3'));
  assert.ok(svg.includes('±0'));
});

test('the removed list shows at most 6 packages, then "and K more"', () => {
  const removed = Array.from({ length: 9 }, (_, i) => ({ name: `pkg-${i}`, stillInstalledVia: null }));
  const svg = renderCard(input({ removed }));
  assert.ok(svg.includes('Removed 9 dependencies'));
  assert.ok(svg.includes('pkg-5'));
  assert.ok(!svg.includes('pkg-6'));
  assert.ok(svg.includes('and 3 more'));
  assert.ok(renderCard(input({ removed: [removed[0]!] })).includes('Removed 1 dependency'));
});

test('long names are cut with an ellipsis instead of overflowing', () => {
  const long = `@scope/${'x'.repeat(200)}`;
  const svg = renderCard(input({ projectName: long, removed: [{ name: long, stillInstalledVia: long }] }));
  assert.ok(!svg.includes('x'.repeat(60)));
  assert.ok(svg.includes('…'));
});

test('renderBadge is a flat shields-style SVG', () => {
  const badge = renderBadge(23);
  assert.ok(badge.startsWith('<svg'));
  assert.ok(badge.includes('−23 deps'));
  assert.ok(badge.includes('depkill'));
  assert.match(badge, /<title>[^<]+<\/title>/);
  assert.ok(!badge.includes('<script') && !badge.includes('href'));
  assert.ok(renderBadge(1).includes('−1 dep<'));
});

test('renderReport is markdown with the same numbers', () => {
  const md = renderReport(input({ notes: ['before: measured without lockfile'] }));
  assert.match(md, /^# depkill report: demo-app/m);
  assert.match(md, /Removed 2 dependencies/);
  assert.match(md, /\| packages \| 120 \| 97 \| −23 \|/);
  assert.match(md, /\| node_modules \| 50 MB \| 30 MB \| −20 MB \|/);
  assert.match(md, /\| install scripts \| 3 \| 1 \| −2 \|/);
  assert.match(md, /\| maintainers you trust \| 40 \| 31 \| −9 \|/);
  assert.match(md, /\| production packages \| 80 \| 60 \| −20 \|/);
  assert.match(md, /`is-number` \(still via `jest`\)/);
  assert.match(md, /measured without lockfile/);
  assert.match(md, /!\[depkill: −2 deps\]\(\.depkill\/badge\.svg\)/);
  assert.match(renderReport(input({ projectName: '*x* | <y>' })), /^# depkill report: \\\*x\\\* \\\| &lt;y&gt;/m);
});

// --- stillInstalledVia ---------------------------------------------------------------------------------

function node(id: string, name: string, deps: string[] = [], version = '1.0.0'): GraphNode {
  return { id, name, version, dir: id, sizeBytes: 1, hasInstallScript: false, isNative: false, deps };
}

function graphOf(nodes: GraphNode[], prod: string[], dev: string[]): DepGraph {
  const byName = (names: string[]): Map<string, string> => new Map(names.map((name) => [name, `node_modules/${name}`]));
  return { nodes: new Map(nodes.map((n) => [n.id, n])), direct: { prod: byName(prod), dev: byName(dev) } };
}

test('stillInstalledVia: checks prod first, labels dev-only hits, and shows version differences', () => {
  const graph = graphOf([
    node('node_modules/express', 'express'),
    node('node_modules/jest', 'jest', ['node_modules/mid']),
    node('node_modules/mid', 'mid', ['node_modules/mid/node_modules/is-number']),
    node('node_modules/mid/node_modules/is-number', 'is-number', [], '1.0.6'),
  ], ['express'], ['jest']);
  assert.equal(stillInstalledVia(graph, 'is-number'), 'jest (dev)');
  assert.equal(stillInstalledVia(graph, 'is-number', '1.0.6'), 'jest (dev)');
  assert.equal(stillInstalledVia(graph, 'is-number', '2.0.0'), 'jest (dev, 1.0.6)');
  assert.equal(stillInstalledVia(graph, 'left-pad'), null);

  const bothGraph = graphOf([
    node('node_modules/prod-dep', 'prod-dep', ['node_modules/prod-dep/node_modules/shared']),
    node('node_modules/prod-dep/node_modules/shared', 'shared', [], '2.1.0'),
    node('node_modules/dev-dep', 'dev-dep', ['node_modules/dev-dep/node_modules/shared']),
    node('node_modules/dev-dep/node_modules/shared', 'shared', [], '1.0.0'),
  ], ['prod-dep'], ['dev-dep']);
  assert.equal(stillInstalledVia(bothGraph, 'shared', '1.0.0'), 'prod-dep (2.1.0)');
  assert.equal(stillInstalledVia(bothGraph, 'shared', '2.1.0'), 'prod-dep');
});

test('I1: detectDrift flags upgrades and additions outside removed closures and discloses them on card and report', () => {
  const before = graphOf([
    node('node_modules/express', 'express', ['node_modules/depd'], '4.18.0'),
    node('node_modules/depd', 'depd', [], '2.0.0'),
    node('node_modules/left-pad', 'left-pad', [], '1.0.0'),
  ], ['express', 'left-pad'], []);
  const after = graphOf([
    node('node_modules/express', 'express', ['node_modules/depd', 'node_modules/extra'], '4.19.0'),
    node('node_modules/depd', 'depd', [], '2.0.0'),
    node('node_modules/extra', 'extra', [], '0.1.0'),
  ], ['express'], []);

  const drift = detectDrift(before, after, new Set(['left-pad']));
  assert.deepEqual(drift, ['+extra@0.1.0', 'express: 4.18.0 → 4.19.0']);

  const withDrift = input({ drift });
  const svg = renderCard(withDrift);
  assert.ok(svg.includes('Totals also include 2 dependency changes not made by depkill (additions/removals/version changes)'), svg);
  const md = renderReport(withDrift);
  assert.match(md, /Totals also include 2 dependency changes not made by depkill \(additions\/removals\/version changes\)/);
  assert.match(md, /- `\+extra@0\.1\.0`/);
  assert.match(md, /- `express: 4\.18\.0 → 4\.19\.0`/);
});

// --- runCard ---------------------------------------------------------------------------------------------

const caseOf = (id: string, source: Case['source']): Case => ({ id, exportId: '#default', source, args: [1], outcome: { kind: 'return', value: 1, argsAfter: [1] } });

function write(root: string, rel: string, text: string): void {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

interface Gated { pkg: string; real: number; generated: number; holdout: number; accepted: number; sandboxed: boolean; checks?: GateCheck[]; }

/** A project whose packages were removed, replaced and gated (gate.json written with the current fingerprint). */
function gatedProject(gated: Gated[], opts: { baseline?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-card-')));
  temps.push(root);
  writeJson(join(root, 'package.json'), { name: 'demo-app', version: '1.0.0', dependencies: { express: '^4' }, devDependencies: { jest: '^29' } });
  mkdirSync(join(root, 'node_modules'));
  if (opts.baseline !== false) {
    const deps = Object.fromEntries([['express', '^4'], ...gated.map((g) => [g.pkg, '^1.0.0'])]);
    writeJson(join(root, '.depkill', 'baseline', 'package.json'), { name: 'demo-app', version: '1.0.0', dependencies: deps, devDependencies: { jest: '^29' } });
  }
  for (const g of gated) {
    const safe = pkgSafe(g.pkg);
    write(root, `src/vendor/${safe}.js`, 'module.exports = (n) => n;\n');
    write(root, `.depkill/${safe}/config.json`, JSON.stringify({ replacement: `src/vendor/${safe}.js` }));
    const cases = [
      ...Array.from({ length: g.real }, (_, i) => caseOf(`c${i}`, i % 2 === 0 ? 'callsite' : 'agent')),
      ...Array.from({ length: g.generated }, (_, i) => caseOf(`g${i}`, 'generated')),
      { ...caseOf('u', 'callsite'), outcome: { kind: 'unsupported', reason: 'timeout' } } as Case,
    ];
    write(root, `.depkill/${safe}/cases.jsonl`, cases.map((c) => `${JSON.stringify(c)}\n`).join(''));
    writeGate(root, g.pkg, {
      realCases: g.real, generatedCases: g.generated, holdoutCases: g.holdout, acceptedMismatches: g.accepted, sandboxed: g.sandboxed,
      checks: g.checks ?? [],
    });
  }
  return root;
}

function writeGate(root: string, pkg: string, overrides: Partial<GateResult>): void {
  const result: GateResult = {
    pkg, pass: true, realCases: 0, generatedCases: 0, acceptedMismatches: 0, checks: [], at: '2026-11-30T00:00:00.000Z',
    sandboxed: true, fingerprint: computeGateFingerprint(detectProject(root), pkg), holdoutCases: 0, holdoutSeed: 1,
    ...overrides,
  };
  writeJson(join(root, '.depkill', pkgSafe(pkg), 'gate.json'), result);
}

const AFTER_GRAPH = graphOf([
  node('node_modules/express', 'express'),
  node('node_modules/jest', 'jest', ['node_modules/is-number']),
  node('node_modules/is-number', 'is-number'),
], ['express'], ['jest']);
const BEFORE_GRAPH = graphOf([...AFTER_GRAPH.nodes.values(), node('node_modules/left-pad', 'left-pad')], ['express', 'left-pad', 'is-number'], ['jest']);

function fakeMeasure(root: string, calls: Array<{ dir: string; offline: boolean; configDir?: string }>, withoutLockfile = false): NonNullable<CardOptions['measure']> {
  return async (dir, pm, opts): Promise<MeasuredInstall> => {
    assert.equal(pm, 'npm');
    calls.push({ dir, offline: opts.offline, configDir: opts.configDir });
    return dir === root
      ? { measurement: AFTER, graph: AFTER_GRAPH, withoutLockfile: false }
      : { measurement: BEFORE, graph: BEFORE_GRAPH, withoutLockfile };
  };
}

const TWO: Gated[] = [
  { pkg: 'left-pad', real: 3, generated: 4, holdout: 18, accepted: 0, sandboxed: true },
  { pkg: 'is-number', real: 2, generated: 0, holdout: 12, accepted: 1, sandboxed: true },
];

test('runCard measures baseline then project, sums the evidence and writes card, badge and report', async () => {
  const root = gatedProject(TWO);
  const calls: Array<{ dir: string; offline: boolean; configDir?: string }> = [];
  const lines: string[] = [];
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, calls), log: (t) => lines.push(t) });
  assert.deepEqual(calls, [
    { dir: join(root, '.depkill', 'baseline'), offline: true, configDir: root },
    { dir: root, offline: true, configDir: root },
  ]);
  assert.deepEqual(result.before, BEFORE);
  assert.deepEqual(result.after, AFTER);
  assert.deepEqual(result.removed, [{ name: 'is-number', stillInstalledVia: 'jest (dev)' }, { name: 'left-pad', stillInstalledVia: null }]);
  assert.equal(result.realCases, 5);
  assert.equal(result.callsiteCases, 3);
  assert.equal(result.agentCases, 2);
  assert.equal(result.generatedCases, 4);
  assert.equal(result.holdoutCases, 30);
  assert.equal(result.acceptedMismatches, 1);
  assert.equal(result.sandboxed, true);
  assert.equal(result.testsSkipped, false);
  assert.equal(result.holdoutSkipped, false);
  assert.equal(result.typecheckSkipped, false);
  assert.deepEqual(result.drift, []);
  assert.equal(result.projectName, 'demo-app');
  assert.deepEqual(result.notes, []);

  assert.equal(readFileSync(join(root, '.depkill', 'card.svg'), 'utf8'), renderCard(result));
  assert.equal(readFileSync(join(root, '.depkill', 'badge.svg'), 'utf8'), renderBadge(2));
  assert.equal(readFileSync(join(root, '.depkill', 'report.md'), 'utf8'), renderReport(result));
  const printed = lines.join('');
  for (const text of ['120 → 97', '50 MB → 30 MB', evidenceLine(result), join('.depkill', 'card.svg'), join('.depkill', 'badge.svg'), join('.depkill', 'report.md')]) {
    assert.ok(printed.includes(text), `printed output lacks ${text}:\n${printed}`);
  }
});

test('R36: one unsandboxed gate makes the whole card unsandboxed', async () => {
  const root = gatedProject([TWO[0]!, { ...TWO[1]!, sandboxed: false }]);
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: () => {} });
  assert.equal(result.sandboxed, false);
  assert.match(readFileSync(join(root, '.depkill', 'card.svg'), 'utf8'), /unsandboxed run/);
});

test('R51: a counted gate that skipped tests or holdout is disclosed on the card and in the report', async () => {
  const skippedTests: GateCheck = { name: 'tests', status: 'skipped', detail: '--skip-tests' };
  const skippedHoldout: GateCheck = { name: 'holdout', status: 'skipped', detail: 'no perturbable arguments in real usage' };
  const skippedTypecheck: GateCheck = { name: 'typecheck', status: 'skipped', detail: 'no tsconfig.json' };
  const passed: GateCheck[] = [{ name: 'tests', status: 'pass', detail: 'npm test passed' }, { name: 'holdout', status: 'pass', detail: '18/18' }];
  const clean = gatedProject([{ ...TWO[0]!, checks: passed }, { ...TWO[1]!, checks: passed }]);
  const none = await runCard(detectProject(clean), { offline: true, measure: fakeMeasure(clean, []), log: () => {} });
  assert.equal(none.testsSkipped, false);
  assert.equal(none.holdoutSkipped, false);
  assert.equal(none.typecheckSkipped, false);
  assert.ok(!/skipped/.test(evidenceLine(none)));

  const root = gatedProject([{ ...TWO[0]!, checks: [skippedTests, passed[1]!, skippedTypecheck] }, { ...TWO[1]!, checks: [passed[0]!, skippedHoldout] }]);
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: () => {} });
  assert.equal(result.testsSkipped, true);
  assert.equal(result.holdoutSkipped, true);
  assert.equal(result.typecheckSkipped, true);
  assert.match(evidenceLine(result), / · tests skipped · holdout skipped · typecheck skipped$/);
  assert.ok(textOf(readFileSync(join(root, '.depkill', 'card.svg'), 'utf8')).includes('tests skipped · holdout skipped · typecheck skipped'));
  assert.ok(readFileSync(join(root, '.depkill', 'report.md'), 'utf8').includes('tests skipped · holdout skipped · typecheck skipped'));
});

test('R51: a gate.json without a checks array is not counted', async () => {
  const root = gatedProject([TWO[0]!]);
  const file = join(root, '.depkill', 'left-pad', 'gate.json');
  const { checks: _dropped, ...rest } = JSON.parse(readFileSync(file, 'utf8')) as GateResult;
  writeJson(file, rest);
  await assert.rejects(runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: () => {} }), /no gated packages yet/);
});

test('R37: a stale or edited gate result is excluded with a reason', async () => {
  const root = gatedProject(TWO);
  write(root, 'src/vendor/left-pad.js', 'module.exports = (n) => n + 0;\n');
  const lines: string[] = [];
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: (t) => lines.push(t) });
  assert.deepEqual(result.removed.map((r) => r.name), ['is-number']);
  assert.equal(result.realCases, 2);
  assert.match(lines.join(''), /left-pad: gate result is stale or edited — re-run depkill gate left-pad/);
});

test('R49: gating B after A (package.json changes) keeps A counted', async () => {
  const root = gatedProject([]);
  for (const g of TWO) {
    const safe = pkgSafe(g.pkg);
    write(root, `src/vendor/${safe}.js`, 'module.exports = (n) => n;\n');
    write(root, `.depkill/${safe}/config.json`, JSON.stringify({ replacement: `src/vendor/${safe}.js` }));
    const cases = Array.from({ length: g.real }, (_, i) => caseOf(`c${i}`, 'callsite'));
    write(root, `.depkill/${safe}/cases.jsonl`, cases.map((c) => `${JSON.stringify(c)}\n`).join(''));
  }
  writeJson(join(root, '.depkill', 'baseline', 'package.json'), { name: 'demo-app', version: '1.0.0', dependencies: { express: '^4', 'left-pad': '^1', 'is-number': '^1' } });
  // A (left-pad) removed and gated while B (is-number) is still a dependency …
  writeJson(join(root, 'package.json'), { name: 'demo-app', version: '1.0.0', dependencies: { express: '^4', 'is-number': '^1' } });
  writeGate(root, 'left-pad', { realCases: 3 });
  // … then B removed (package.json changes again) and gated.
  writeJson(join(root, 'package.json'), { name: 'demo-app', version: '1.0.0', dependencies: { express: '^4' } });
  writeGate(root, 'is-number', { realCases: 2 });
  const lines: string[] = [];
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: (t) => lines.push(t) });
  assert.deepEqual(result.removed.map((r) => r.name), ['is-number', 'left-pad'], lines.join(''));
  assert.equal(result.realCases, 5);
});

test('R50: gate A, uninstall B without a gate: the card names B as an un-gated removal', async () => {
  const root = gatedProject([TWO[0]!]);
  const baseline = join(root, '.depkill', 'baseline', 'package.json');
  writeJson(baseline, { name: 'demo-app', version: '1.0.0', dependencies: { express: '^4', 'left-pad': '^1', 'b-pkg': '^1' },
    devDependencies: { jest: '^29', 'c-dev': '^1' }, optionalDependencies: { 'd-opt': '^1' } });
  const lines: string[] = [];
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: (t) => lines.push(t) });
  assert.deepEqual(result.removed.map((r) => r.name), ['left-pad']);
  assert.deepEqual(result.ungatedRemovals, ['b-pkg', 'c-dev', 'd-opt']);
  const caveat = 'Totals also include 3 removals without a depkill gate: b-pkg, c-dev, d-opt';
  assert.ok(readFileSync(join(root, '.depkill', 'card.svg'), 'utf8').includes(caveat));
  assert.ok(readFileSync(join(root, '.depkill', 'report.md'), 'utf8').includes('- `b-pkg`'));
  assert.ok(lines.join('').includes(caveat));
  assert.match(readFileSync(join(root, '.depkill', 'card.svg'), 'utf8'), /Removed 1 dependency/);

  const gatedOnly = gatedProject(TWO);
  const clean = await runCard(detectProject(gatedOnly), { offline: true, measure: fakeMeasure(gatedOnly, []), log: () => {} });
  assert.deepEqual(clean.ungatedRemovals, []);
  assert.ok(!readFileSync(join(gatedOnly, '.depkill', 'card.svg'), 'utf8').includes('without a depkill gate'));
});

test('R49: a package back in package.json or imported again is excluded', async () => {
  const root = gatedProject(TWO);
  writeJson(join(root, 'package.json'), { name: 'demo-app', version: '1.0.0', dependencies: { express: '^4' }, devDependencies: { jest: '^29', 'left-pad': '^1' } });
  write(root, 'src/index.js', "const isNumber = require('is-number');\nisNumber(1);\n");
  const lines: string[] = [];
  await assert.rejects(runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: (t) => lines.push(t) }), /no gated packages yet/);
  const printed = lines.join('');
  assert.match(printed, /left-pad: left-pad is in devDependencies of package\.json again — re-run depkill gate left-pad/);
  assert.match(printed, /is-number: is-number is imported again at src\/index\.js:1 — re-run depkill gate is-number/);
});

test('R37: counts that disagree with the fingerprinted cases.jsonl are treated as edited', async () => {
  const root = gatedProject(TWO);
  const file = join(root, '.depkill', 'left-pad', 'gate.json');
  writeJson(file, { ...readJson<GateResult>(file), realCases: 3000 });
  const lines: string[] = [];
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: (t) => lines.push(t) });
  assert.deepEqual(result.removed.map((r) => r.name), ['is-number']);
  assert.match(lines.join(''), /left-pad: gate result is stale or edited — re-run depkill gate left-pad/);
});

test('runCard skips failed, malformed and mislabelled gate results', async () => {
  const root = gatedProject(TWO);
  writeGate(root, 'left-pad', { pass: false });
  const lines: string[] = [];
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: (t) => lines.push(t) });
  assert.deepEqual(result.removed.map((r) => r.name), ['is-number']);
  assert.match(lines.join(''), /left-pad: gate has not passed — re-run depkill gate left-pad/);

  writeFileSync(join(root, '.depkill', 'left-pad', 'gate.json'), '{ nope');
  writeJson(join(root, '.depkill', 'is-number', 'gate.json'), { ...readJson<GateResult>(join(root, '.depkill', 'is-number', 'gate.json')), pkg: 'left-pad' });
  const logged: string[] = [];
  await assert.rejects(runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, []), log: (t) => logged.push(t) }),
    (error: unknown) => error instanceof DepkillError && error.exitCode === 2 && /no gated packages yet/.test(error.message));
  assert.match(logged.join(''), /left-pad: gate result is stale or edited — re-run depkill gate left-pad/);
  assert.match(logged.join(''), /is-number: gate result is stale or edited — re-run depkill gate is-number/);
});

test('runCard without any gate result or baseline is a usage error', async () => {
  const none = gatedProject([]);
  const measure = async (): Promise<MeasuredInstall> => assert.fail('nothing to measure');
  await assert.rejects(runCard(detectProject(none), { offline: true, measure, log: () => {} }), /no gated packages yet/);

  const noBaseline = gatedProject(TWO, { baseline: false });
  await assert.rejects(runCard(detectProject(noBaseline), { offline: true, measure, log: () => {} }),
    (error: unknown) => error instanceof DepkillError && /re-run depkill record/.test(error.message));
  assert.ok(!existsSync(join(noBaseline, '.depkill', 'card.svg')));
});

test('runCard notes a measurement taken without a lockfile', async () => {
  const root = gatedProject(TWO);
  const result = await runCard(detectProject(root), { offline: true, measure: fakeMeasure(root, [], true), log: () => {} });
  assert.deepEqual(result.notes, ['before: measured without lockfile']);
  assert.match(readFileSync(join(root, '.depkill', 'report.md'), 'utf8'), /before: measured without lockfile/);
});

// --- CLI ---------------------------------------------------------------------------------------------------

async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  // Binary chunks are the test runner's own protocol (it reports over stdout): pass them through.
  const capture = (sink: string[], original: typeof process.stdout.write, stream: NodeJS.WriteStream) => ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    if (typeof chunk !== 'string') return (original as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
    sink.push(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture(out, origOut, process.stdout);
  process.stderr.write = capture(err, origErr, process.stderr);
  try {
    const code = await main(argv);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test('CLI: card is registered, takes no arguments and fails with exit 2 before anything is gated', async () => {
  const help = await runCli(['--help']);
  assert.match(help.stdout, /^ {2}card +\S/m);
  const root = gatedProject([]);
  const extra = await runCli(['card', 'left-pad', '--cwd', root]);
  assert.equal(extra.code, 2);
  const none = await runCli(['card', '--cwd', root, '--offline']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /no gated packages yet/);
});

test('CLI: card --json --offline runs real clean installs and prints only the CardInput', { timeout: 240_000 }, async () => {
  // No dependencies before or after, no lockfile: npm installs nothing, offline, in two temp dirs.
  const root = gatedProject([TWO[0]!], { baseline: false });
  writeJson(join(root, 'package.json'), { name: 'demo-app', version: '1.0.0' });
  writeJson(join(root, '.depkill', 'baseline', 'package.json'), { name: 'demo-app', version: '1.0.0' });
  writeGate(root, 'left-pad', { realCases: 3, generatedCases: 4, holdoutCases: 18 });
  const { code, stdout, stderr } = await runCli(['card', '--cwd', root, '--json', '--offline']);
  assert.equal(code, 0, stderr);
  const result = JSON.parse(stdout) as CardInput;
  assert.equal(stdout, `${JSON.stringify(result, null, 2)}\n`);
  const zero: Measurement = { packages: 0, prodPackages: 0, bytes: 0, prodBytes: 0, installScripts: 0, maintainers: null };
  assert.deepEqual(result.before, zero);
  assert.deepEqual(result.after, zero);
  assert.deepEqual(result.removed, [{ name: 'left-pad', stillInstalledVia: null }]);
  assert.deepEqual(result.notes, ['before: measured without lockfile', 'after: measured without lockfile']);
  assert.match(stderr, /Measuring/);
  assert.ok(existsSync(join(root, '.depkill', 'card.svg')));
});

