// R38: the `fs` a replacement sees is a guarded view — every path it passes must resolve (through symlinks) to a
// file inside the project root, outside `<root>/.depkill` and outside any `node_modules`. This blocks reading the
// recorded cases or the original package even on Node without the stable permission model.
//
// The builtin's exports are patched in place (`fs`, `fs.promises` = `fs/promises`, with and without `node:`), then
// `syncBuiltinESMExports()` pushes the patched functions to ESM named imports, so `require('fs')`,
// `import fs from 'node:fs'`, `import { readFileSync } from 'fs'` and `process.getBuiltinModule('fs')` all agree.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

type Access = 'read' | 'write';
/** How a fs function takes paths: each checked argument position and whether that path is read or written. */
export type FsPathRule = Array<[position: number, access: Access]>;

const read: FsPathRule = [[0, 'read']];
const write: FsPathRule = [[0, 'write']];
/** Source read, destination written (copy, link, symlink target → link path). */
const copy: FsPathRule = [[0, 'read'], [1, 'write']];
const move: FsPathRule = [[0, 'write'], [1, 'write']];

/**
 * R40: every path-taking function of `fs` (callback and Sync forms) and `fs.promises`, with its path positions.
 * Sources and destinations are both checked for copy/link/rename/symlink, so a replacement cannot plant a copy,
 * link or symlink to `.depkill` / `node_modules` content inside the project.
 */
export const FS_PATH_RULES: Record<string, FsPathRule> = Object.fromEntries(Object.entries({
  access: read, exists: read, lstat: read, open: read, opendir: read, readdir: read, readFile: read,
  readlink: read, realpath: read, stat: read, statfs: read, watch: read, watchFile: read, unwatchFile: read,
  createReadStream: read, openAsBlob: read,
  appendFile: write, chmod: write, chown: write, lchmod: write, lchown: write, lutimes: write, mkdir: write,
  mkdtemp: write, mkdtempDisposable: write, mkstemp: write, rm: write, rmdir: write, truncate: write, unlink: write, utimes: write, writeFile: write,
  createWriteStream: write,
  copyFile: copy, cp: copy, link: copy, symlink: copy, rename: move,
}).flatMap(([name, rule]) => [[name, rule], [`${name}Sync`, rule]]));

/** Functions that take only file descriptors (or no path at all): passed through unchanged. */
export const FS_NO_PATH = new Set([
  'close', 'fchown', 'fchmod', 'fdatasync', 'fstat', 'fsync', 'ftruncate', 'futimes', 'read', 'readv', 'write', 'writev',
].flatMap((name) => [name, `${name}Sync`]).concat(['_toUnixTimestamp']));

/** Pattern-based APIs a path check cannot judge: denied outright. Any function not listed anywhere is denied too. */
export const FS_DENIED = new Set(['glob', 'globSync']);

const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';

type Fn = (...args: unknown[]) => unknown;

/**
 * R45: the guard runs in the same realm as the replacement, so it uses only intrinsics captured when it is installed
 * (before any replacement code runs) and never a method looked up on a prototype at call time: a replacement may
 * patch `Buffer.prototype`, `String.prototype`, `Function.prototype.apply`, array iterators, `process.cwd` …
 */
function captureIntrinsics() {
  return {
    apply: Reflect.apply,
    getPrototypeOf: Reflect.getPrototypeOf,
    hasOwn: Object.hasOwn,
    assign: Object.assign,
    objectToString: Object.prototype.toString,
    stringPrototype: String.prototype as object,
    toLowerCase: String.prototype.toLowerCase,
    isProxy: types.isProxy,
    isUint8Array: types.isUint8Array,
    Uint8Array,
    URL,
    urlToString: URL.prototype.toString,
    decoder: new TextDecoder('utf-8', { ignoreBOM: true }),
    decode: TextDecoder.prototype.decode,
    fileURLToPath,
    resolve: path.resolve,
    relative: path.relative,
    isAbsolute: path.isAbsolute,
    dirname: path.dirname,
    basename: path.basename,
    join: path.join,
    cwd: process.cwd,
    realpath: fs.realpathSync.native,
    fsConstants: fs.constants,
    Error,
  };
}

/** First path segment, and whether any segment is `node_modules`: scanned by index, no prototype methods. */
function segments(value: string): { first: string; nodeModules: boolean } {
  let first: string | null = null;
  let current = '';
  let nodeModules = false;
  for (let i = 0; i <= value.length; i++) {
    const ch = i < value.length ? value[i] : '/';
    if (ch === '/' || ch === '\\') {
      if (first === null) first = current;
      if (current === 'node_modules') nodeModules = true;
      current = '';
    } else {
      current += ch;
    }
  }
  return { first: first ?? '', nodeModules };
}

export function guardFs(root: string, allowed: string[]): void {
  const $ = captureIntrinsics();
  const fold = (value: string): string => (FOLD_CASE ? $.apply($.toLowerCase, value, []) as string : value);
  const real = (value: string): string => {
    let cur = value;
    let suffix = '';
    for (;;) {
      try {
        const base = $.realpath(cur) as string;
        return suffix === '' ? base : $.join(base, suffix);
      } catch {
        const parent = $.dirname(cur);
        if (parent === cur) return value;
        const part = $.basename(cur);
        suffix = suffix === '' ? part : $.join(part, suffix);
        cur = parent;
      }
    }
  };
  const fail = (message: string): never => {
    throw $.assign(new $.Error(`depkill sandbox: ${message}`), { code: 'ERR_DEPKILL_DENIED' });
  };
  const verb = (mode: Access): string => (mode === 'read' ? 'reading' : 'writing');

  const rootReal = fold(real($.resolve(root)));
  /** Null-prototype lookup table: a patched `Set.prototype.has` cannot widen it. */
  const exempt = Object.create(null) as Record<string, true>;
  for (const file of allowed) {
    exempt[fold($.resolve(file))] = true;
    exempt[fold(real(file))] = true;
  }

  /**
   * R45: the one string a path argument names, computed once from intrinsics: a string as is; a Buffer/Uint8Array
   * from an intrinsic copy of its bytes; a URL from its intrinsic serialisation, re-parsed into a fresh URL (own
   * getters on the argument are never read). null for a file descriptor (a number, which only a guarded open can
   * produce). Anything else is refused.
   */
  const pathString = (value: unknown, mode: Access): string | null => {
    if (typeof value === 'number') return null;
    if (typeof value === 'string') return value;
    if ($.isUint8Array(value)) return $.apply($.decode, $.decoder, [new $.Uint8Array(value as Uint8Array)]) as string;
    if (typeof value === 'object' && value !== null && !$.isProxy(value)) {
      let href: string | undefined;
      try {
        href = $.apply($.urlToString, value, []) as string;
      } catch {
        // not a URL instance (the brand check failed)
      }
      if (href !== undefined) {
        try {
          return $.fileURLToPath(new $.URL(href));
        } catch {
          return fail(`${verb(mode)} ${href} is not allowed (not a file: URL)`);
        }
      }
    }
    return fail(`${verb(mode)} a path given as ${$.apply($.objectToString, value, []) as string} is not allowed (pass a string, Buffer or URL)`);
  };

  /**
   * Node's fs treats any path value whose prototype chain has an `href` as a URL (its internal `isURL`), so a polluted
   * `String.prototype` would turn the checked string into a different file. Checked without running any getter.
   */
  const assertNotUrlLike = (): void => {
    for (let proto: object | null = $.stringPrototype; proto !== null; proto = $.getPrototypeOf(proto)) {
      if ($.isProxy(proto) || $.hasOwn(proto, 'href')) fail('String.prototype was patched to look like a URL');
    }
  };

  /** `value` made absolute against `base` or the real working directory (never through a patched process.cwd). */
  const absolute = (value: string, mode: Access, base?: string): string => {
    if (value.length >= 2 && value[1] === ':' && !$.isAbsolute(value)) fail(`${verb(mode)} a drive-relative path (${value}) is not allowed`);
    return $.resolve(base ?? ($.apply($.cwd, process, []) as string), value);
  };

  const assertAllowed = (shown: string, abs: string, mode: Access): void => {
    const target = fold(real(abs));
    if (exempt[target] === true || exempt[fold(abs)] === true) return;
    const rel = $.relative(rootReal, target);
    const { first, nodeModules } = segments(rel);
    const outside = rel === '' ? false : $.isAbsolute(rel) || first === '..';
    if (outside || first === '.depkill' || nodeModules || segments(fold(abs)).nodeModules) fail(`${verb(mode)} ${shown} is not allowed`);
  };

  const WRITE_OPEN_FLAGS = $.fsConstants.O_WRONLY | $.fsConstants.O_RDWR | $.fsConstants.O_CREAT | $.fsConstants.O_TRUNC | $.fsConstants.O_APPEND;
  const assertReadOnlyOpen = (flags: unknown, allowCallback: boolean): void => {
    if (flags === undefined || (allowCallback && typeof flags === 'function')) return;
    if (typeof flags === 'string') {
      if (flags === 'r' || flags === 'rs' || flags === 'sr') return;
      fail('writing is not allowed');
    }
    if (typeof flags === 'number' && (flags & WRITE_OPEN_FLAGS) === 0) return;
    fail('writing is not allowed');
  };

  /**
   * Normalises and checks every path argument of `rule` in place (R45: fs receives exactly the absolute string that
   * was checked). m1: all write operations (and non-read open flags) are denied even inside the project root.
   */
  const checkArgs = (name: string, rule: FsPathRule, args: unknown[]): void => {
    if (name === 'open' || name === 'openSync') assertReadOnlyOpen(args[1], name === 'open');
    const isSymlink = name === 'symlink' || name === 'symlinkSync';
    let linkDir: string | undefined;
    let writes = false;
    for (let i = rule.length - 1; i >= 0; i--) {
      const position = rule[i]![0];
      const mode = rule[i]![1];
      if (mode === 'write') writes = true;
      const value = pathString(args[position], mode);
      if (value === null) continue;
      assertNotUrlLike();
      if (isSymlink && position === 0) {
        // Where the link will point (relative to its directory) and, conservatively, the target read from the cwd.
        assertAllowed(value, absolute(value, mode, linkDir), mode);
        assertAllowed(value, absolute(value, mode), mode);
        args[position] = value;
      } else {
        const abs = absolute(value, mode);
        assertAllowed(value, abs, mode);
        args[position] = abs;
        if (isSymlink) linkDir = $.dirname(abs);
      }
    }
    if (writes) fail('writing is not allowed');
  };
  const denied = (name: string) => function deniedFs(): never {
    return fail(`fs.${name} is not available to a replacement`);
  };

  const wrap = (name: string, rule: FsPathRule, original: Fn): Fn => {
    const guarded = function guardedFs(this: unknown, ...args: unknown[]): unknown {
      checkArgs(name, rule, args);
      return $.apply(original, this, args);
    };
    // realpath(Sync).native and friends.
    for (const key of Object.keys(original)) {
      const sub = (original as unknown as Record<string, unknown>)[key];
      if (typeof sub === 'function') (guarded as unknown as Record<string, unknown>)[key] = wrap(name, rule, sub as Fn);
    }
    return guarded;
  };

  const patch = (target: Record<string, unknown>): void => {
    for (const name of Object.keys(target)) {
      const value = target[name];
      // Classes (Stats, ReadStream, Dir…) open paths through the patched functions; FS_NO_PATH functions take fds.
      if (typeof value !== 'function' || !/^[a-z_]/.test(name) || FS_NO_PATH.has(name)) continue;
      const rule = FS_PATH_RULES[name];
      target[name] = rule !== undefined && !FS_DENIED.has(name) ? wrap(name, rule, value as Fn) : denied(name);
      if (target[name] === value) throw new Error(`depkill sandbox: cannot guard fs.${name}`);
    }
  };

  const fsExports = fs as unknown as Record<string, unknown>;
  patch(fs.promises as unknown as Record<string, unknown>);
  patch(fsExports);
  syncBuiltinESMExports();
}
