// R33/R39: runtime builtin allowlist for replacement replays (`kind: 'file'` targets only — never for original packages).
// Installed in the child after its own imports and before the replacement loads. Every way a replacement could
// reach the original package, other code or the network goes through one of the hooks below and throws, which
// makes the case's outcome differ from the recorded one (a check failure). The originals live in this closure
// only; the replaced properties are non-writable and non-configurable.
import { realpathSync } from 'node:fs';
import Module, { isBuiltin } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { guardFs } from './fsguard.js';

/**
 * R39: the only builtins a replacement may load (with or without `node:`). Everything else — code loading,
 * processes, network, inspection, and any builtin added in a future Node — is denied.
 */
export const ALLOWED_BUILTINS = new Set([
  'assert', 'assert/strict', 'buffer', 'crypto', 'events', 'fs', 'fs/promises', 'os', 'path', 'path/posix', 'path/win32',
  'punycode', 'querystring', 'stream', 'stream/promises', 'stream/web', 'string_decoder', 'timers', 'timers/promises',
  'url', 'util', 'util/types', 'zlib',
]);

/** Is `specifier` a builtin on the replacement allowlist? */
export function isAllowedBuiltin(specifier: string): boolean {
  if (!isBuiltin(specifier)) return false;
  return ALLOWED_BUILTINS.has(specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier);
}

/** Is `specifier` a builtin a replacement may not load (any builtin off the allowlist)? */
export function isDeniedBuiltin(specifier: string): boolean {
  return isBuiltin(specifier) && !isAllowedBuiltin(specifier);
}

class DeniedError extends Error {
  code = 'ERR_DEPKILL_DENIED';
  constructor(what: string) {
    super(`depkill sandbox: ${what} is not available to a replacement`);
    this.name = 'Error';
  }
}

function deny(what: string): never {
  throw new DeniedError(what);
}

/** Replaces `target[name]` for good; fails closed (the child stops) when the property cannot be replaced. */
function lock(target: object, name: string, value: unknown): void {
  try {
    Object.defineProperty(target, name, { value, writable: false, configurable: false, enumerable: false });
  } catch {
    (target as Record<string, unknown>)[name] = value;
  }
  if ((target as Record<string, unknown>)[name] !== value) throw new Error(`depkill sandbox: cannot replace ${name}`);
}

const fold = (path: string): string => (process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path);

interface CjsInternals {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
  _resolveFilename(request: string, parent: unknown, isMain: boolean): string;
  prototype: { require(id: string): unknown; _compile(content: string, filename: string, ...rest: unknown[]): unknown };
  registerHooks?: (hooks: { resolve: (specifier: string, context: unknown, next: (s: string, c?: unknown) => { url: string }) => { url: string } }) => unknown;
  register?: (specifier: string, parentURL: string | URL, options?: { data?: unknown }) => void;
}

/** Locks down this process for replaying the replacement at `targetPath`. */
export function lockDownForReplacement(targetPath: string, root: string = process.cwd()): void {
  const files = new Set([fold(resolve(targetPath))]);
  try {
    files.add(fold(realpathSync.native(targetPath)));
  } catch {
    // a missing target fails to load anyway
  }
  const urls = new Set([...files].map((file) => fold(pathToFileURL(file).href)));
  const isTarget = (file: string): boolean => files.has(fold(file));

  const cjs = Module as unknown as CjsInternals;
  if (typeof cjs.registerHooks === 'function') {
    cjs.registerHooks({
      resolve(specifier, context, next) {
        if (isBuiltin(specifier)) {
          if (isDeniedBuiltin(specifier)) deny(`"${specifier}"`);
          return next(specifier, context);
        }
        let result: { url: string };
        try {
          result = next(specifier, context);
        } catch {
          return deny(`"${specifier}"`);
        }
        if (result.url.startsWith('node:')) {
          if (isDeniedBuiltin(result.url)) deny(`"${specifier}"`);
          return result;
        }
        if (!urls.has(fold(result.url))) deny(`"${specifier}"`);
        return result;
      },
    });
  } else if (typeof cjs.register === 'function') {
    cjs.register('./esm-hooks.js', import.meta.url, {
      data: {
        urls: [...urls],
        allowedBuiltins: [...ALLOWED_BUILTINS],
        foldCase: process.platform === 'win32' || process.platform === 'darwin',
      },
    });
  }

  const originalLoad = cjs._load;
  const originalResolve = cjs._resolveFilename;
  const originalRequire = cjs.prototype.require;
  const originalCompile = cjs.prototype._compile;

  /** Builtins pass unless denied; anything else only when it resolves to the replacement file itself. */
  const check = (request: unknown, parent: unknown, isMain: boolean): void => {
    if (typeof request !== 'string') deny('a non-string module request');
    if (isBuiltin(request)) {
      if (isDeniedBuiltin(request)) deny(`"${request}"`);
      return;
    }
    let file: string;
    try {
      file = originalResolve.call(cjs, request, parent, isMain);
    } catch {
      return deny(`"${request}"`);
    }
    if (!isTarget(file)) deny(`"${request}"`);
  };

  lock(cjs, '_load', function load(this: unknown, request: string, parent: unknown, isMain: boolean): unknown {
    check(request, parent, isMain);
    return originalLoad.call(this, request, parent, isMain);
  });
  lock(cjs.prototype, 'require', function require(this: unknown, id: string): unknown {
    check(id, this, false);
    return originalRequire.call(this, id);
  });
  // Compiling source text as a CommonJS module is code generation: only the replacement itself, once.
  // CommonJS only: an ES module target is never compiled through Module (and cannot reach a Module instance).
  let compiled = /\.mjs$/i.test(targetPath);
  lock(cjs.prototype, '_compile', function compile(this: unknown, content: string, filename: string, ...rest: unknown[]): unknown {
    if (compiled || typeof filename !== 'string' || !isTarget(filename)) deny('compiling module source');
    compiled = true;
    return originalCompile.call(this, content, filename, ...rest);
  });

  const originalGetBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof originalGetBuiltin === 'function') {
    lock(process, 'getBuiltinModule', (id: string): unknown => {
      if (typeof id !== 'string' || isDeniedBuiltin(id)) deny(`process.getBuiltinModule(${JSON.stringify(String(id))})`);
      return originalGetBuiltin.call(process, id);
    });
  }
  for (const name of ['binding', '_linkedBinding', 'dlopen']) {
    lock(process, name, () => deny(`process.${name}`));
  }
  // R38: fs confined to the project, outside .depkill and node_modules (the replacement file itself excepted).
  guardFs(root, [targetPath]);
  for (const name of ['fetch', 'WebSocket', 'EventSource']) {
    lock(globalThis, name, function denied(): never {
      return deny(`${name} (network access)`);
    });
  }
}
