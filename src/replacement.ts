import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { DepkillError, type ProjectInfo } from './types.js';
import { pkgSafe, readJson, stateDir } from './util/fs.js';

/** Replacement files for a package, as absolute paths: `root` serves `#…` export ids, `subpaths['/sub']` serves `/sub#…`. */
export interface ReplacementFiles {
  root: string;
  subpaths: Record<string, string>;
}

interface ReplacementConfig {
  replacement?: unknown;
  subpaths?: unknown;
}

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTENSIONS = new Set(['.ts', '.mts', '.cts']);

function configPath(project: ProjectInfo, pkg: string): string {
  return join(stateDir(project.root, pkg), 'config.json');
}

function howToSet(project: ProjectInfo, pkg: string): string {
  const where = relative(project.root, configPath(project, pkg)).split('\\').join('/');
  return `Pass --replacement <path>, or create ${where} with { "replacement": "src/vendor/${pkgSafe(pkg)}.ts" } `
    + '(paths relative to the project root; add "subpaths": { "/sub": "<path>" } for subpath imports).';
}

function readConfig(project: ProjectInfo, pkg: string): ReplacementConfig | null {
  const file = configPath(project, pkg);
  if (!existsSync(file)) return null;
  let config: unknown;
  try {
    config = readJson<unknown>(file);
  } catch (error) {
    throw new DepkillError(`${error instanceof Error ? error.message : String(error)}. ${howToSet(project, pkg)}`);
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new DepkillError(`${file} must be a JSON object. ${howToSet(project, pkg)}`);
  }
  return config as ReplacementConfig;
}

/** Case-insensitive file systems (Windows, default macOS) compare paths without case. */
function foldCase(path: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
}

/**
 * R29: a replacement must be the project's own code. Its real path (symlinks resolved) must lie inside the
 * project root, not under any `node_modules` segment (the package itself, or any other dependency) and not
 * under `<root>/.depkill/` (the recorded original, build output).
 */
function assertProjectFile(project: ProjectInfo, file: string, what: string): void {
  const real = realpathSync.native(file);
  const rel = relative(foldCase(realpathSync.native(project.root)), foldCase(real));
  if (rel === '' || isAbsolute(rel) || rel.split(sep)[0] === '..') {
    throw new DepkillError(`${what} ${real} is outside the project (${project.root}); the replacement must be project code.`);
  }
  const segments = rel.split(sep).map((segment) => segment.toLowerCase());
  if (segments.includes('node_modules')) {
    throw new DepkillError(`${what} ${real} is inside node_modules; the replacement must be your own project code, not a dependency.`);
  }
  if (segments[0] === '.depkill') {
    throw new DepkillError(`${what} ${real} is inside .depkill/ (recorded original or build output); write the replacement in your sources.`);
  }
}

/** Absolute path of an existing replacement file inside the project; relative paths are taken from the project root. */
function existingFile(project: ProjectInfo, path: string, what: string): string {
  const file = resolve(project.root, path);
  let isFile = false;
  try {
    isFile = statSync(file).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw new DepkillError(`${what} ${file} does not exist.`);
  assertProjectFile(project, file, what);
  return file;
}

function readSubpaths(project: ProjectInfo, pkg: string, value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const bad = (): DepkillError => new DepkillError(
    `"subpaths" in ${configPath(project, pkg)} must map subpaths starting with "/" to file paths, e.g. { "/sub": "src/vendor/sub.ts" }.`,
  );
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw bad();
  const subpaths: Record<string, string> = {};
  for (const [subpath, path] of Object.entries(value)) {
    if (!subpath.startsWith('/') || subpath.includes('#') || typeof path !== 'string' || path === '') throw bad();
    subpaths[subpath] = existingFile(project, path, `Replacement for ${pkg}${subpath}:`);
  }
  return subpaths;
}

/**
 * Replacement files of `pkg`: the root file from `override` (`--replacement`) or `.depkill/<pkg-safe>/config.json`
 * `{ "replacement": "<path>" }`, plus the config's `"subpaths"` files. Relative paths resolve from the project
 * root. DepkillError (exit 2) when nothing is configured, the config is malformed or a file does not exist.
 */
export function resolveReplacementFiles(project: ProjectInfo, pkg: string, override?: string): ReplacementFiles {
  const config = readConfig(project, pkg);
  const subpaths = readSubpaths(project, pkg, config?.subpaths);
  if (override !== undefined) return { root: existingFile(project, override, 'Replacement file'), subpaths };
  if (config === null) throw new DepkillError(`No replacement configured for ${pkg}. ${howToSet(project, pkg)}`);
  if (typeof config.replacement !== 'string' || config.replacement === '') {
    throw new DepkillError(`"replacement" in ${configPath(project, pkg)} must be a file path. ${howToSet(project, pkg)}`);
  }
  return { root: existingFile(project, config.replacement, 'Replacement file'), subpaths };
}

/** Absolute path of the root replacement file (see resolveReplacementFiles). */
export function resolveReplacement(project: ProjectInfo, pkg: string, override?: string): string {
  return resolveReplacementFiles(project, pkg, override).root;
}

function transpile(project: ProjectInfo, file: string, commonJs: boolean): string {
  const ts = project.ts;
  if (ts === null) throw new DepkillError(`Cannot load ${file}: install typescript or write the replacement in JS.`);
  const source = readFileSync(file, 'utf8');
  const output = ts.transpileModule(source, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: {
      module: commonJs ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const errors = (output.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errors.length > 0) {
    const first = errors[0]!;
    const line = first.file !== undefined && first.start !== undefined ? first.file.getLineAndCharacterOfPosition(first.start).line + 1 : 1;
    throw new DepkillError(`Cannot transpile ${file}:${line}: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}`);
  }
  // Content-addressed (path + source), yet the file is rewritten on every call: see below.
  const hash = createHash('sha256').update(file).update('\0').update(source).digest('hex').slice(0, 16);
  const dir = join(stateDir(project.root), '.build');
  const out = join(dir, `${hash}${commonJs ? '.cjs' : '.mjs'}`);
  // Always (re)written: cheap, and a file left half-written by an interrupted run can never be reused.
  mkdirSync(dir, { recursive: true });
  writeFileSync(out, output.outputText);
  return out;
}

/**
 * A path the child runtime can import for replacement `file`: `.js/.mjs/.cjs` as is; `.ts/.mts` transpiled to ESM
 * `.depkill/.build/<hash>.mjs`, `.cts` to CommonJS `<hash>.cjs` (hash: sha256 of path + source, 16 hex chars).
 * DepkillError when TypeScript is unavailable, the file has syntax errors or the extension is not supported.
 */
export function loadableReplacement(project: ProjectInfo, file: string): string {
  const ext = extname(file).toLowerCase();
  if (JS_EXTENSIONS.has(ext)) return file;
  if (TS_EXTENSIONS.has(ext)) return transpile(project, file, ext === '.cts');
  throw new DepkillError(`Unsupported replacement file type ${file}: use .js, .mjs, .cjs, .ts, .mts or .cts.`);
}
