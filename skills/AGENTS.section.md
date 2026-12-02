## Removing npm dependencies (depkill)

When asked to remove, replace, inline or kill a dependency, use depkill and follow this loop. A dependency is
removed only when `npx depkill gate <pkg>` passes. `<pkg-safe>` = package name with `/` replaced by `__`.

1. `npx depkill scan`: take the top `candidate` that is a plain utility function (or the package the user named). Skip
   packages whose exports return functions or objects with behavior (middleware factories, plugins, clients) and
   never pick `unsupported`. `unused` packages are simply uninstalled (if uninstalled after the first `depkill record`,
   the card names them as removals without a gate). Prefer a platform API listed under `Alternatives`.
2. `npx depkill record <pkg>` (package still installed; add `--from-tests` to capture real runtime arguments while running the project's tests). Read the call sites and `.depkill/<pkg-safe>/cases.jsonl`.
   If cases are thin or record says `no inputs for <id>`, write realistic argument lists to
   `.depkill/<pkg-safe>/inputs.mjs` and record again:
   `export default { '#default': [['5', 3, '0']], '#name': [['foo-bar']], '/sub#default': [[{ a: 1 }, 'a']] };`
   (export ids: `#default`, `#name`, `/sub#name`; the used ones are in `.depkill/<pkg-safe>/meta.json`).
   Record before rewiring imports (or restore them first): record reads the current imports.
3. Write the smallest self-contained replacement in `src/vendor/<pkg-safe>.ts` (`.js` in JS projects; in a project
   whose code lives elsewhere, such as `lib/`, put it in `lib/vendor/` so it ships with the code that imports it) and
   set `.depkill/<pkg-safe>/config.json` to `{ "replacement": "src/vendor/<pkg-safe>.ts" }` (add
   `"subpaths": { "/sub": "<file>" }` for `pkg/sub` imports). Exports are looked up strictly. ESM (`.ts`, `.mts`,
   `.mjs`, or `.js` with `"type": "module"`): `export default function f() {}` serves `#default`,
   `export function name() {}` serves `#name`. CommonJS (`.cjs`, or `.js` without `"type": "module"`):
   `module.exports = function f() {}` serves `#default`; `module.exports = { padLeft, padRight }` (shorthand or
   `key: identifier` entries only) or `exports.name = ...` serves `#name`. In a `.cts` file write
   `module.exports = ...`, not `export default` (or simply use `.js`/`.ts`). Prefer platform APIs.
4. `npx depkill check <pkg>` until every real (`callsite`/`agent`) case passes; zero comparable cases is a failure.
   Outcomes compare return values, thrown errors and argument mutations, including non-enumerable string properties,
   property descriptors (`writable`, `enumerable`, `configurable`, getters/setters) and null prototypes.
   Fix mismatching `generated` cases, or list one in `.depkill/<pkg-safe>/accepted.json` as
   `[{ "caseId": "<generated case id>", "reason": "<honest, specific reason>" }]` only when the input is
   impossible in this codebase (at most 10% of the compared generated cases).
5. Rewire every import of `<pkg>` to the replacement (keep each file's `require` or `import` style), uninstall it
   with the project's package manager, then
   `npx depkill gate <pkg>` until it passes (checks: cases-real, cases-generated, holdout, removed, no-new-deps,
   no-imports-left, wired, ships, self-contained, not-copied, no-embedded-outputs, typecheck, tests). If `holdout` fails, make
   the replacement correct in general; never special-case those inputs. Use `--skip-tests` only when the user
   explicitly asks, never to get past a failing test (the card discloses skipped tests or holdout).
6. Repeat if asked; finish with `npx depkill card` (needs at least one passed gate) and show the user
   `.depkill/card.svg` and `.depkill/report.md`. Projects can run `npx depkill verify` in CI to re-verify all gated
   replacements against their pinned `cases.jsonl` fixtures. If the project's linter or test runner scans dot-folders (e.g.
   ESLint flat config), add `.depkill/` to its ignores.

Hard rules for replacements: never copy the package source; never import the package, other packages or relative
files; never read or mention `.depkill/` or `node_modules`; never hardcode recorded outputs; import only these
Node builtins: assert, assert/strict, buffer, crypto, events, fs, fs/promises, os, path, path/posix, path/win32,
punycode, querystring, stream, stream/promises, stream/web, string_decoder, timers, timers/promises, url, util,
util/types, zlib (no `node:process` import, no `eval`/`new Function`, no network). Also avoid: `process` /
`globalThis` / `global` / `module` used as values, `.constructor` outside comparisons, the strings `'constructor'`,
`'require'`, `'Function'`, `'eval'`, and module-level `arguments` (all fail `self-contained`). Without
TypeScript in the project (or when it cannot parse the file) the scan is stricter: any `arguments`, a bare
`constructor`, and the words `require`, `eval` and `Function` are flagged even in comments and strings. Never edit
`.depkill/baseline/`, `cases.jsonl` or other depkill state; change evidence only through `inputs.mjs` + record.
Never add dependencies or weaken tests to pass the gate. If a package cannot be replaced honestly, restore it and
tell the user why.
