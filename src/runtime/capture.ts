// Preload hook injected via NODE_OPTIONS=--import during `depkill record <pkg> --from-tests`.
// Intercepts CommonJS `Module._load` for DEPKILL_CAPTURE_PKG and records real comparable argument lists.
import { appendFileSync } from 'node:fs';
import Module from 'node:module';

import { encode } from '../serialize.js';
import { findTag, liveValueReason, opaqueCtor } from './inspect.js';

const pkg = process.env.DEPKILL_CAPTURE_PKG;
const captureFile = process.env.DEPKILL_CAPTURE_FILE;
const max = Math.max(1, Number(process.env.DEPKILL_CAPTURE_MAX ?? '200') || 200);

if (pkg && captureFile) {
  const seen = new Set<string>();
  const cache = new Map<string, WeakMap<object, unknown>>();

  const recordCall = (exportId: string, args: unknown[]): void => {
    try {
      if (seen.size >= max) return;
      if (liveValueReason(args, 'leaves in its arguments') !== null) return;
      const encoded = encode(args);
      if (opaqueCtor(encoded) !== null || findTag(encoded, '$fn') !== null) return;
      const key = `${exportId}\0${JSON.stringify(encoded)}`;
      if (seen.has(key)) return;
      seen.add(key);
      appendFileSync(captureFile, `${JSON.stringify({ exportId, args: encoded })}\n`);
    } catch {
      // Capture must never break the project's test suite.
    }
  };

  const wrapFn = (fn: (...a: unknown[]) => unknown, exportId: string): unknown => new Proxy(fn, {
    apply(target, thisArg, argArray) {
      recordCall(exportId, argArray);
      return Reflect.apply(target, thisArg, argArray);
    },
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop === 'string' && prop !== 'constructor' && prop !== 'then' && typeof value === 'function') {
        return wrapFn(value as (...a: unknown[]) => unknown, `${exportId.split('#')[0]}#${prop}`);
      }
      return value;
    },
  });

  const wrapExports = (exports: unknown, subpath: string): unknown => {
    if ((typeof exports !== 'object' || exports === null) && typeof exports !== 'function') return exports;
    let byObj = cache.get(subpath);
    if (byObj === undefined) {
      byObj = new WeakMap();
      cache.set(subpath, byObj);
    }
    const obj = exports as object;
    if (byObj.has(obj)) return byObj.get(obj);

    let wrapped: unknown;
    if (typeof exports === 'function') {
      wrapped = wrapFn(exports as (...a: unknown[]) => unknown, `${subpath}#default`);
    } else {
      const fnCache = new Map<string, unknown>();
      wrapped = new Proxy(obj, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof prop === 'string' && prop !== 'constructor' && prop !== 'then' && typeof value === 'function') {
            if (!fnCache.has(prop)) {
              fnCache.set(prop, wrapFn(value as (...a: unknown[]) => unknown, `${subpath}#${prop}`));
            }
            return fnCache.get(prop);
          }
          return value;
        },
      });
    }
    byObj.set(obj, wrapped);
    return wrapped;
  };

  const cjs = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
  const originalLoad = cjs._load;
  cjs._load = function captureLoad(this: unknown, request: string, parent: unknown, isMain: boolean): unknown {
    const loaded = originalLoad.call(this, request, parent, isMain);
    if (typeof request === 'string' && (request === pkg || request.startsWith(`${pkg}/`))) {
      const subpath = request === pkg ? '' : request.slice(pkg.length);
      return wrapExports(loaded, subpath);
    }
    return loaded;
  };
}
