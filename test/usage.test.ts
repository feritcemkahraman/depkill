import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProject } from '../src/project.js';
import type { ProjectInfo, TsModule, UsageSite } from '../src/types.js';
import { listSourceFiles, scanUsage } from '../src/usage.js';
import { collectWithFallback } from '../src/usage/fallback.js';

const fixture = realpathSync(fileURLToPath(new URL('../../test/fixtures/basic-app', import.meta.url)));
const typescript = createRequire(import.meta.url)('typescript') as TsModule;
const detected = detectProject(fixture);
const modes: Array<[string, ProjectInfo]> = [
  ['ts', { ...detected, ts: typescript }],
  ['fallback', { ...detected, ts: null }],
];

function withTempDir(fn: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depkill-usage-')));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, ...rel.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

function tempProject(root: string, ts: TsModule | null): ProjectInfo {
  return { root, pm: 'npm', lockfile: null, pkg: {}, hasTsconfig: false, ts };
}

const union = (sites: UsageSite[]): string[] => [...new Set(sites.flatMap((s) => s.exportIds))].sort();

// A file exercising every import form; one package per form so each can be asserted on its own.
const KITCHEN_SINK = [
  "import def, { a, b as c, type T } from 'pkg';", // 1
  "import * as ns from 'ns-pkg';", // 2
  'ns.foo(); ns.bar;', // 3
  "import 'side';", // 4
  "import fs from 'node:fs';", // 5
  "import path from 'path';", // 6
  "import rel from './rel';", // 7
  "const { x, y: z } = require('cjs-destr');", // 8
  "const m = require('cjs-member'); m.one(); m.two;", // 9
  "const both = require('cjs-both'); both(); both.extra();", // 10
  "const lazy = import('dyn-pkg');", // 11
  "export { e1, e2 as e3 } from 'reexp';", // 12
  "export * from 'star';", // 13
  "import get from '@scope/name/deep/path';", // 14
  "// import fake from 'commented';", // 15
  "/* require('commented2') */", // 16
  "import type { Only } from 'types-only';", // 17
  "const plain = require('cjs-plain');", // 18
  "require('cjs-side');", // 19
  "import * as unusedNs from 'ns-unused';", // 20
  "import {", // 21
  '  multi1,', // 22
  '  multi2 as renamed,', // 23
  "} from 'multi-line';", // 24
  'export const v: T = def(a, c, x, z, plain, lazy, get, multi1, renamed);', // 25
  'const lp = require(', // 26 (Prettier trailing comma)
  "  'long-pkg',", // 27
  ');', // 28
  "const data = await import('json-pkg/data.json', { with: { type: 'json' } });", // 29 (import attributes)
  'export { lp, data };', // 30
].join('\n');

const EXPECTED: Record<string, { line: number; exportIds: string[] }> = {
  pkg: { line: 1, exportIds: ['#a', '#b', '#default'] },
  'ns-pkg': { line: 2, exportIds: ['#bar', '#foo'] },
  side: { line: 4, exportIds: [] },
  'cjs-destr': { line: 8, exportIds: ['#x', '#y'] },
  'cjs-member': { line: 9, exportIds: ['#one', '#two'] },
  'cjs-both': { line: 10, exportIds: ['#default', '#extra'] },
  'dyn-pkg': { line: 11, exportIds: ['#*'] },
  reexp: { line: 12, exportIds: ['#e1', '#e2'] },
  star: { line: 13, exportIds: ['#*'] },
  '@scope/name': { line: 14, exportIds: ['/deep/path#default'] },
  'types-only': { line: 17, exportIds: [] },
  'cjs-plain': { line: 18, exportIds: ['#default'] },
  'cjs-side': { line: 19, exportIds: [] },
  'ns-unused': { line: 20, exportIds: ['#*'] },
  'multi-line': { line: 21, exportIds: ['#multi1', '#multi2'] },
  'long-pkg': { line: 26, exportIds: ['#default'] },
  'json-pkg': { line: 29, exportIds: ['/data.json#*'] },
};

for (const [mode, project] of modes) {
  test(`${mode}: pad-left-lite has one require site in src/index.js`, () => {
    const sites = scanUsage(project, new Set(['pad-left-lite']));
    assert.equal(sites.length, 1);
    const [site] = sites;
    assert.equal(site.pkg, 'pad-left-lite');
    assert.equal(site.file, 'src/index.js');
    assert.equal(site.line, 1);
    assert.equal(site.specifier, 'pad-left-lite');
    assert.deepEqual(site.exportIds, ['#default']);
  });

  test(`${mode}: esm-only-lite named + subpath default, attributed to the package`, () => {
    const sites = scanUsage(project, new Set(['esm-only-lite']));
    assert.deepEqual(union(sites), ['#slug', '/sub#default']);
    assert.ok(sites.every((s) => s.pkg === 'esm-only-lite' && s.file === 'src/esm.mjs'));
    const sub = sites.find((s) => s.specifier === 'esm-only-lite/sub');
    assert.ok(sub);
    assert.equal(sub.pkg, 'esm-only-lite');
    assert.equal(sub.line, 3);
  });

  test(`${mode}: unused-lite has zero sites`, () => {
    assert.deepEqual(scanUsage(project, new Set(['unused-lite'])), []);
  });

  test(`${mode}: several packages at once, sorted by file then line`, () => {
    const sites = scanUsage(project, new Set(['pad-left-lite', 'is-odd-lite', 'esm-only-lite']));
    assert.deepEqual(
      sites.map((s) => [s.file, s.line, s.pkg]),
      [
        ['src/esm.mjs', 1, 'is-odd-lite'],
        ['src/esm.mjs', 2, 'esm-only-lite'],
        ['src/esm.mjs', 3, 'esm-only-lite'],
        ['src/index.js', 1, 'pad-left-lite'],
      ],
    );
  });

  test(`${mode}: every import form maps to the documented export ids`, () => {
    withTempDir((root) => {
      writeFiles(root, { 'src/lib/all.ts': KITCHEN_SINK });
      const names = new Set([...Object.keys(EXPECTED), 'fs', 'commented', 'commented2', 'rel']);
      const sites = scanUsage(tempProject(root, project.ts), names);
      const actual = Object.fromEntries(sites.map((s) => [s.pkg, { line: s.line, exportIds: s.exportIds }]));
      // Fallback fail-safe pass (R19) scans raw text, so commented-out imports are over-reported as `#*`.
      const expected = mode === 'fallback'
        ? { ...EXPECTED, commented: { line: 15, exportIds: ['#*'] }, commented2: { line: 16, exportIds: ['#*'] } }
        : EXPECTED;
      assert.deepEqual(actual, expected);
      assert.equal(sites.length, Object.keys(expected).length);
      // Windows: relative to root with forward slashes.
      assert.ok(sites.every((s) => s.file === 'src/lib/all.ts'));
      assert.equal(sites.find((s) => s.pkg === '@scope/name')?.specifier, '@scope/name/deep/path');
    });
  });

  test(`${mode}: node:-prefixed builtins are never reported`, () => {
    withTempDir((root) => {
      writeFiles(root, { 'a.js': "const fs = require('node:fs');\nimport p from 'node:path';\nimport x from 'node:fs/promises';\n" });
      assert.deepEqual(scanUsage(tempProject(root, project.ts), new Set(['fs', 'path', 'node:path'])), []);
    });
  });

  test(`${mode}: an npm package sharing a builtin name is reported when asked for`, () => {
    withTempDir((root) => {
      writeFiles(root, {
        'a.mjs': [
          "import { EventEmitter } from 'events';",
          "import { once } from 'node:events';",
          "const u = require('util');",
          'export { EventEmitter, once, u };',
        ].join('\n'),
      });
      const sites = scanUsage(tempProject(root, project.ts), new Set(['events']));
      assert.deepEqual(sites.map((s) => [s.line, s.specifier, s.exportIds]), [[1, 'events', ['#EventEmitter']]]);
    });
  });

  test(`${mode}: import.meta.resolve is a usage site with no export ids`, () => {
    withTempDir((root) => {
      writeFiles(root, { 'm.mjs': "const where = import.meta.resolve('meta-pkg/sub');\nexport { where };\n" });
      const sites = scanUsage(tempProject(root, project.ts), new Set(['meta-pkg']));
      assert.deepEqual(sites.map((s) => [s.line, s.pkg, s.specifier, s.exportIds]), [[1, 'meta-pkg', 'meta-pkg/sub', []]]);
    });
  });

  test(`${mode}: a backtick inside a regex after return does not hide later requires`, () => {
    withTempDir((root) => {
      writeFiles(root, {
        // The later template literal would pair with a misread regex backtick and hide the require between them.
        'r.js': [
          'function f(s) {',
          '  return /`/.test(s);',
          '}',
          "const after = require('after-regex');",
          'module.exports = { f, after, t: `later` };',
        ].join('\n'),
      });
      const sites = scanUsage(tempProject(root, project.ts), new Set(['after-regex']));
      assert.deepEqual(sites.map((s) => [s.line, s.exportIds]), [[4, ['#default']]]);
    });
  });

  test(`${mode}: a stray backtick in JSX text does not hide later requires`, () => {
    withTempDir((root) => {
      writeFiles(root, {
        'help.jsx': ['export const Help = () => <p>Run `npm i</p>;', "const after = require('after-jsx');", 'export { after };'].join('\n'),
      });
      const sites = scanUsage(tempProject(root, project.ts), new Set(['after-jsx']));
      assert.deepEqual(sites.map((s) => [s.line, s.exportIds]), [[2, ['#default']]]);
    });
  });

  test(`${mode}: strings, templates and regex literals do not create sites; member chains, spread and ?. bind`, () => {
    withTempDir((root) => {
      writeFiles(root, {
        'edge.js': [
          // Astral characters (surrogate pairs) must not shift the comment/string mask.
          'const msg = "\u{1F600}\u{1F600}\u{1F600} require(\'in-string\')";',
          "const re = /['\"]/; const viaProp = require('chain').helper;",
          "const spread = require('spreader'); const copy = { ...spread };",
          "import * as whole from 'ns-whole'; console.log(whole, msg, re, viaProp, copy);",
          "const opt = require('optional'); opt?.maybe();",
          "const t = `import x from 'in-template'`;",
        ].join('\n'),
      });
      const names = new Set(['in-string', 'chain', 'spreader', 'ns-whole', 'optional', 'in-template']);
      const sites = scanUsage(tempProject(root, project.ts), names);
      assert.deepEqual(
        sites.map((s) => [s.line, s.pkg, s.exportIds]),
        [
          // Fallback fail-safe pass (R18): import-shaped text inside literals is over-reported as `#*`.
          ...(mode === 'fallback' ? [[1, 'in-string', ['#*']]] : []),
          [2, 'chain', ['#helper']],
          [3, 'spreader', ['#default']],
          [4, 'ns-whole', ['#*']],
          [5, 'optional', ['#maybe']],
          ...(mode === 'fallback' ? [[6, 'in-template', ['#*']]] : []),
        ],
      );
    });
  });

  // R19 probes: a lexer mistake turns `//` or `/*` inside a later real template (or regex) into a "comment".
  const hiddenProbes: Array<[string, string, string[], number]> = [
    ['a: url in a template after a stray JSX backtick', 'a.jsx',
      ['export const P = () => <p>Run `npm i</p>;', 'const t = `later`;', "const u = `http://x`; const b = require('hidden');", 'const z = `end`;', 'export { t, u, b, z };'], 3],
    ['b: url with substitution after a stray JSX backtick', 'b.jsx',
      ['export const P = () => <p>Run `npm i</p>;', 'const t = `later`;', "const u = `https://${host}/api`; const b = require('hidden');", 'const z = `end`;', 'export { t, u, b, z };'], 3],
    ['c: glob opening a block comment after a stray JSX backtick', 'c.jsx',
      ['export const P = () => <p>Run `npm i</p>;', 'const g = `src/*.js`;', "const b = require('hidden');", 'const e = `*/`;', 'export { g, b, e };'], 3],
    ['d: regex literal after `if (...)` read as comment', 'd.js',
      ["if (ok) /\\/\\//.test(s); const b = require('hidden');", 'module.exports = b;'], 1],
    // R20 probes: a comment between the keyword, `(`, `from` and the specifier, plus a lexer mistake on the line.
    ['r20-1: webpack magic comment in import() after a stray JSX backtick', 'w1.jsx',
      ['export const P = () => <p>Run `npm i</p>;', 'const t = `later`;', 'const u = `http://x`; const L = lazy(() => import(/* webpackChunkName: "h" */ \'hidden\'));', 'export { t, u, L };'], 3],
    ['r20-2: block comment in require() after a stray JSX backtick', 'w2.jsx',
      ['export const P = () => <p>Run `npm i</p>;', 'const t = `later`;', "const u = `http://x`; const b = require(/* c */ 'hidden');", 'export { t, u, b };'], 3],
    ['r20-3: line comment in require() after a stray JSX backtick', 'w3.jsx',
      ['export const P = () => <p>Run `npm i</p>;', 'const t = `later`;', 'const u = `http://x`; const b = require( // why', " 'hidden');", 'export { t, u, b };'], 3],
    ['r20-4: block comment after `from` following a regex read as comment', 'w4.js',
      ["if (ok) /\\/\\//.test(s); import x from /* c */ 'hidden';", 'export { x };'], 1],
  ];
  for (const [name, file, lines, line] of hiddenProbes) {
    test(`${mode}: hidden-import probe ${name}`, () => {
      withTempDir((root) => {
        writeFiles(root, { [file]: lines.join('\n') });
        const sites = scanUsage(tempProject(root, project.ts), new Set(['hidden']));
        assert.deepEqual(sites.map((s) => [s.line, s.pkg]), [[line, 'hidden']]);
      });
    });
  }

  test(`${mode}: a stray JSX backtick pairing with a later template does not hide imports`, () => {
    withTempDir((root) => {
      writeFiles(root, {
        'pair.jsx': ['export const P = () => <p>Run `npm i</p>;', "const a = require('hidden');", 'const t = `later`;', 'export { a, t };'].join('\n'),
      });
      const sites = scanUsage(tempProject(root, project.ts), new Set(['hidden']));
      assert.deepEqual(sites.map((s) => [s.line, s.pkg]), [[2, 'hidden']]);
    });
  });

  test(`${mode}: keyword-named properties before a division do not start a regex`, () => {
    withTempDir((root) => {
      writeFiles(root, {
        'div.js': [
          "const obj = { in: 4, of: 2 }; const r = obj.in / 2; const q = require('mem-in');",
          "const w = obj?.of / 2; const v = require('mem-of'); module.exports = { r, q, w, v };",
        ].join('\n'),
      });
      const sites = scanUsage(tempProject(root, project.ts), new Set(['mem-in', 'mem-of']));
      assert.deepEqual(sites.map((s) => [s.line, s.pkg, s.exportIds]), [[1, 'mem-in', ['#default']], [2, 'mem-of', ['#default']]]);
    });
  });

  test(`${mode}: a package name in an ordinary string is not a usage site`, () => {
    withTempDir((root) => {
      writeFiles(root, { 's.js': "const s = 'pad-left-lite';\nconst list = [\"pad-left-lite\", `pad-left-lite`];\nmodule.exports = { s, list };\n" });
      assert.deepEqual(scanUsage(tempProject(root, project.ts), new Set(['pad-left-lite'])), []);
    });
  });

  test(`${mode}: require.resolve is a usage site with no export ids; typeof import() types are not`, () => {
    withTempDir((root) => {
      writeFiles(root, {
        'r.ts': [
          "const main = require.resolve('resolved');",
          "const sub = require . resolve('resolved/sub', { paths: [__dirname] });",
          "type T = typeof import('type-only-import');",
          "const s = \"require.resolve('in-string')\";",
          'export { main, sub, s };',
          'export type { T };',
        ].join('\n'),
      });
      const names = new Set(['resolved', 'type-only-import', 'in-string']);
      const sites = scanUsage(tempProject(root, project.ts), names);
      assert.deepEqual(
        sites.map((s) => [s.line, s.pkg, s.specifier, s.exportIds]),
        [
          [1, 'resolved', 'resolved', []],
          [2, 'resolved', 'resolved/sub', []],
          // Fallback fail-safe pass (R18) over-reports import-shaped text inside a string.
          ...(mode === 'fallback' ? [[4, 'in-string', 'in-string', []]] : []),
        ],
      );
    });
  });

  test(`${mode}: jsx and tsx files are scanned`, () => {
    withTempDir((root) => {
      writeFiles(root, {
        'c.jsx': "import React from 'react';\nexport const C = () => <div className=\"x\">{React.version}</div>;\n",
        'd.tsx': "import { useState } from 'react';\nexport const D = (p: { n: number }) => <b>{useState(p.n)[0]}</b>;\n",
      });
      const sites = scanUsage(tempProject(root, project.ts), new Set(['react']));
      assert.deepEqual(
        sites.map((s) => [s.file, s.line, s.exportIds]),
        [['c.jsx', 1, ['#default']], ['d.tsx', 1, ['#useState']]],
      );
    });
  });
}

test('ts: `import x = require()` binds like require', () => {
  withTempDir((root) => {
    writeFiles(root, { 'legacy.ts': "import legacy = require('legacy-eq');\nlegacy.run();\n" });
    const sites = scanUsage(tempProject(root, typescript), new Set(['legacy-eq']));
    assert.deepEqual(sites.map((s) => [s.line, s.exportIds]), [[1, ['#run']]]);
  });
});

test('ts: a TypeScript module that throws falls back to the regex scanner for that file', () => {
  const broken = {
    ...typescript,
    createSourceFile: () => {
      throw new Error('old typescript');
    },
  } as TsModule;
  const sites = scanUsage({ ...detected, ts: broken }, new Set(['pad-left-lite', 'esm-only-lite']));
  assert.deepEqual(
    sites.map((s) => [s.file, s.line, s.pkg, s.exportIds]),
    [
      ['src/esm.mjs', 2, 'esm-only-lite', ['#slug']],
      ['src/esm.mjs', 3, 'esm-only-lite', ['/sub#default']],
      ['src/index.js', 1, 'pad-left-lite', ['#default']],
    ],
  );
});

test('fallback: comment gaps in the safety pass stay fast on 50 KB of comment runs', () => {
  const runs = '/* */'.repeat(10_000); // 50 KB
  const text = [`require${runs}(${runs}x`, `import${runs}(${runs}x`, `from${runs}x`, `require${runs}.${runs}x`, `${runs}'hidden'`].join('\n');
  const started = performance.now();
  const sites = collectWithFallback(text, (s) => s === 'hidden');
  const elapsed = performance.now() - started;
  assert.deepEqual(sites, []);
  assert.ok(elapsed < 200, `took ${elapsed.toFixed(1)} ms`);
});

test('fallback: file paths are relative to root with forward slashes', () => {
  const [site] = scanUsage({ ...detected, ts: null }, new Set(['pad-left-lite']));
  assert.equal(site.file, ['src', 'index.js'].join('/'));
  assert.ok(!site.file.includes(sep === '/' ? '\\' : sep));
});

test('listSourceFiles returns sorted absolute source paths and skips ignored folders', () => {
  withTempDir((root) => {
    const keep = ['a.js', 'b.cjs', 'c.mjs', 'd.jsx', 'e.ts', 'f.cts', 'g.mts', 'h.tsx', 'i.vue', 'j.svelte', 'k.astro', 'src/deep/i.ts', 'App.JS', 'k.TSX'];
    const skip = [
      'types.d.ts', 'Upper.D.TS', 'src/x.d.mts', 'data.json', 'readme.md',
      'node_modules/p/index.js', 'dist/out.js', 'build/out.js', '.depkill/x/r.js',
      'coverage/c.js', '.git/hooks/h.js', '.cache/z.ts', 'src/node_modules/q.js',
    ];
    writeFiles(root, Object.fromEntries([...keep, ...skip].map((f) => [f, '// x\n'])));
    const files = listSourceFiles(root);
    assert.deepEqual(files, keep.map((f) => join(root, ...f.split('/'))).sort());
  });
});

test('listSourceFiles on the fixture finds only the app sources', () => {
  assert.deepEqual(listSourceFiles(fixture), [join(fixture, 'src', 'esm.mjs'), join(fixture, 'src', 'index.js')]);
});

test('m7: scanUsage scans .vue, .svelte and .astro files with the fallback scanner even when ts is present', () => {
  withTempDir((root) => {
    writeFiles(root, {
      'src/App.vue': "<template><div/></template>\n<script setup>\nimport padLeft from 'pad-left-lite';\npadLeft('a', 2);\n</script>\n",
      'src/Widget.svelte': "<script>\nimport { slug } from 'esm-only-lite';\nslug('a');\n</script>\n",
      'src/Page.astro': "---\nimport isOdd from 'is-odd-lite';\nisOdd(1);\n---\n<html/>\n",
    });
    const sites = scanUsage(tempProject(root, typescript), new Set(['pad-left-lite', 'esm-only-lite', 'is-odd-lite']));
    assert.deepEqual(
      sites.map((s) => ({ file: s.file, pkg: s.pkg, exportIds: s.exportIds })),
      [
        { file: 'src/App.vue', pkg: 'pad-left-lite', exportIds: ['#default'] },
        { file: 'src/Page.astro', pkg: 'is-odd-lite', exportIds: ['#default'] },
        { file: 'src/Widget.svelte', pkg: 'esm-only-lite', exportIds: ['#slug'] },
      ],
    );
  });
});

test('ts: namespace default alias (import * as ns; const m = ns.default; m.merge()) resolves #merge', () => {
  withTempDir((root) => {
    writeFiles(root, {
      'src/a.mjs': [
        "import * as ns from 'cjs-ns';",
        "import * as ns2 from 'cjs-ns-direct';",
        "import * as ns3 from 'cjs-ns-call';",
        'const m = ns.default;',
        'm.merge(a, b);',
        'ns2.default.merge(a, b);',
        'const fn = ns3.default;',
        'fn(1);',
        '',
      ].join('\n'),
    });
    const sites = scanUsage(tempProject(root, typescript), new Set(['cjs-ns', 'cjs-ns-direct', 'cjs-ns-call']));
    assert.deepEqual(
      sites.map((s) => ({ pkg: s.pkg, exportIds: s.exportIds })),
      [
        { pkg: 'cjs-ns', exportIds: ['#merge'] },
        { pkg: 'cjs-ns-direct', exportIds: ['#merge'] },
        { pkg: 'cjs-ns-call', exportIds: ['#default'] },
      ],
    );
  });
});
