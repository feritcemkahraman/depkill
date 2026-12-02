---
name: depkill
description: Remove an npm dependency by rewriting it locally and proving behavior is unchanged. Use when asked to remove, replace, inline or kill a dependency, or reduce node_modules / supply-chain surface.
---

# depkill: remove a dependency, prove nothing broke

depkill records how an npm package behaves in this project, replays those cases against your local
replacement, and gates the removal. You write the replacement; depkill decides whether the removal passes.
A dependency is removed only when `npx depkill gate <pkg>` passes. Never claim success before that.

`<pkg-safe>` below is the package name with `/` replaced by `__` (`@scope/name` -> `@scope__name`).
All depkill state lives in `.depkill/` at the project root.

## The loop

1. **Pick a package.** Run `npx depkill scan` (add `--offline` to skip registry lookups).
   - Take the top `candidate` that is a plain utility function, or the package the user named. Skip packages
     whose exports return functions or objects with behavior (middleware factories, plugins, clients): record
     marks those cases unsupported and warns that the export cannot be proven.
   - `unused` means no source file imports it: uninstall it and run the project's tests, because some packages
     are loaded by name at runtime (view engines, plugins, presets); reinstall it if they fail. No proof is
     involved; if it is uninstalled after the first `depkill record`, `card` names it as a removal without a gate.
   - Never pick `unsupported` (native module, too large, more than 8 used exports, tooling/CLI/types-only use).
   - The scan's `Alternatives (module-replacements)` list names a platform API or lighter option when one
     exists: prefer it.

2. **Record.** `npx depkill record <pkg>` (the package must still be installed; pass `--from-tests` to also capture
   real non-literal arguments observed while running the project's test suite).
   - Read the call sites and `.depkill/<pkg-safe>/cases.jsonl`: one case per line,
     `{ "id", "exportId", "source": "callsite" | "agent" | "generated", "args", "outcome" }`.
   - Export ids: `#default` (default export or the CommonJS `module.exports` function), `#name` (named export or
     member), `/sub#default` / `/sub#name` (subpath imports such as `pkg/sub`). The used ids are in
     `.depkill/<pkg-safe>/meta.json` (`exportIds`).
   - Call-site and type-generated inputs need the project's own `typescript`. Without it, or when the record
     output says `no inputs for <id>` or the cases do not cover how the code really calls the package, write
     realistic inputs to `.depkill/<pkg-safe>/inputs.mjs` and run `npx depkill record <pkg>` again:

     ```js
     // .depkill/<pkg-safe>/inputs.mjs: each export id maps to a list of argument lists
     export default {
       '#default': [['5', 3, '0'], ['abc', 6]],
       '#camelCase': [['foo-bar'], ['Foo Bar'], ['']],
       '/get#default': [[{ a: { b: 1 } }, 'a.b']],
     };
     ```

     Use the values the project actually passes (read the call sites), plus their edge cases. These become
     `agent` cases, which count as real usage.
   - Re-record before you rewire the imports (or restore them first): `record` takes the export ids and call-site
     inputs from the imports that exist right now.

3. **Replace.** Write the smallest self-contained replacement in `src/vendor/<pkg-safe>.ts` (or `.js` in a
   JavaScript project; in a project whose code lives elsewhere, such as `lib/`, use `lib/vendor/`, so the file
   ships with the code that imports it) and point depkill at it in `.depkill/<pkg-safe>/config.json`:

   ```json
   { "replacement": "src/vendor/<pkg-safe>.ts" }
   ```

   Add `"subpaths": { "/sub": "src/vendor/<pkg-safe>-sub.ts" }` when the project imports `pkg/sub`. Paths are
   relative to the project root and must be project files (not under `node_modules` or `.depkill`).
   - Export what the ids need, in the module system of the replacement file. Exports are looked up strictly.
     ESM (`.ts`, `.mts`, `.mjs`, or `.js` in a project with `"type": "module"`): `export default` serves
     `#default`, a named export serves each `#name`:

     ```ts
     export default function padLeft(value: string, width: number, fill = ' '): string { /* ... */ }
     export function camelCase(text: string): string { /* ... */ }
     ```

     CommonJS (`.cjs`, or `.js` in a project without `"type": "module"`): `module.exports = fn` serves `#default`;
     `module.exports = { name, other }` (shorthand or `key: identifier` entries only, e.g.
     `module.exports = { padLeft, padRight }`) or `exports.name = ...` serves each `#name`:

     ```js
     module.exports = function padLeft(value, width, fill) { /* ... */ };   // #default
     // or, for named ids:
     module.exports = { camelCase, kebabCase };                             // #camelCase, #kebabCase
     ```

     A `.cts` file is CommonJS too: write `module.exports = ...` there, not `export default` (or simply use
     `.js` / `.ts`).
   - One file per entry point; it may import only these Node builtins (with or without `node:`): assert,
     assert/strict, buffer, crypto, events, fs, fs/promises, os, path, path/posix, path/win32, punycode,
     querystring, stream, stream/promises, stream/web, string_decoder, timers, timers/promises, url, util,
     util/types, zlib. No relative imports, no other packages, no `node:process` import (use the global
     `process.x` directly), no `fetch`/network.
   - Prefer platform APIs (`String.prototype.padStart`, `structuredClone`, `Array.prototype.flat`, ...).

4. **Check.** `npx depkill check <pkg>` and fix the replacement until every real case (`callsite`, `agent`)
   matches. It prints each failing case with args, expected and actual outcome (full list in
   `.depkill/<pkg-safe>/check.json`). Outcomes compare return values, thrown error name + message, and argument
   mutations, including own non-enumerable string properties, property descriptors (`writable`, `enumerable`,
   `configurable`, getter/setter presence and read value), and null prototypes. Symbol properties and class prototype
   chains are not compared.
   `No comparable cases — nothing was proven` is a failure: add inputs (step 2).
   - Mismatching `generated` cases: fix them. Only when an input is impossible in this codebase (for example a
     type the code never passes) may you accept it, in `.depkill/<pkg-safe>/accepted.json`:

     ```json
     [{ "caseId": "generated-#default-17", "reason": "pad length is always a positive literal in this project" }]
     ```

     Only `generated` case ids, each with an honest, specific reason. Accepted mismatches may not exceed 10% of
     the compared generated cases, and the card shows how many were accepted.

5. **Remove.** Rewire every import and require of `<pkg>` (including `pkg/sub`) to your replacement, using the
   module system the importing file already uses (`require('<pkg>')` becomes `require('./vendor/<pkg-safe>.js')`,
   `import x from '<pkg>'` becomes `import x from './vendor/<pkg-safe>.js'`), uninstall
   it with the project's package manager (`npm uninstall <pkg>`, `pnpm remove <pkg>`, `yarn remove <pkg>`), then
   run `npx depkill gate <pkg>` until it passes. The gate checks, in order:
   `cases-real`, `cases-generated`, `holdout`, `removed`, `no-new-deps`, `no-imports-left`, `wired`, `ships`,
   `self-contained`, `not-copied`, `no-embedded-outputs`, `typecheck`, `tests` (typecheck and tests run once the others pass;
   `--test-cmd "<cmd>"` sets the test command). Use `--skip-tests` only when the user explicitly asks for it,
   never to get past a failing test; a skipped `tests` or `holdout` check is shown on the card.
   - `holdout` fails: depkill ran fresh inputs near the real usage against the original package and your
     replacement and they differed. Fix the replacement so it is correct in general. Never special-case those
     inputs; a different replacement gets a different holdout set.
   - `cases-real` says there is no real-usage evidence: add `inputs.mjs` (step 2). Recording needs the package
     installed and reads the current imports, so reinstall it and restore its imports, record, then rewire and
     uninstall again.

6. **Report.** Repeat for the next candidate if the user asked for more. Finish with `npx depkill card` (it needs
   at least one package whose gate passed) and show the user `.depkill/card.svg` and `.depkill/report.md` (it also
   writes `.depkill/badge.svg`). If the project's linter or test runner scans dot-folders (for example ESLint flat
   config), add `.depkill/` to its ignores.

## Hard rules

- Never copy the package source (the `not-copied` check compares your code with the recorded original, also with
  local names normalized). Write your own implementation.
- Never import or require the package, any other package, or relative files from the replacement.
- Never read `.depkill/` or `node_modules` from the replacement (the strings themselves fail the gate).
- Never hardcode recorded outputs or build a lookup table of them; compute the result.
- Only the allowed Node builtins above; no `eval`, `new Function`, computed access on `globalThis` / `process` /
  `module` / `require`, or long encoded blobs.
- These also fail `self-contained`, so avoid them even in honest code: `process`, `globalThis`, `global` or
  `module` used as a value (write `process.env.X`, not `const p = process`), `.constructor` outside a comparison,
  the strings `'constructor'`, `'require'`, `'Function'`, `'eval'` (also in destructuring), and `arguments` at
  module level.
- Without TypeScript in the project (or when it cannot parse the file) the scan is stricter: any `arguments`, a
  bare `constructor`, and the words `require`, `eval` and `Function` are flagged even in comments and strings.
- Never edit `.depkill/baseline/`, `cases.jsonl`, `meta.json`, `original/`, `runtime/` or `gate.json`. Change
  evidence only by changing `inputs.mjs` and re-recording.
- Do not add dependencies; do not weaken the project's tests or typecheck to make the gate pass, and do not use
  `--skip-tests` unless the user asked for it.
- If a package cannot be replaced honestly (the gate keeps failing for a real behavior you cannot reproduce),
  stop, restore it, and tell the user why.
