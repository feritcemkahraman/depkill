import { Buffer } from 'node:buffer';
import { types } from 'node:util';
import type { Encoded, Outcome } from './types.js';

/**
 * Lossless-where-possible JSON encoding of arbitrary JS values.
 * Non-JSON values become tagged objects (`{ "$u": 1 }`, `{ "$map": [...] }`, ...);
 * plain objects with any own `$`-prefixed key are escaped as `{ "$obj": {...} }`.
 * Circular references become `{ "$ref": "<path of the ancestor>" }` where the root path is `$`.
 * Encoding never throws: throwing getters are recorded as `$err` values.
 */

type EncodedObject = { [k: string]: Encoded };
type Ancestors = Map<object, string>;
type Refs = Map<string, unknown>;

const ROOT = '$';
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const ERROR_CTORS: Record<string, ErrorConstructor> = {
  Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError,
};
const TYPED_ARRAY_PROTO: unknown = Object.getPrototypeOf(Uint8Array.prototype);

// ---------- paths (shared by encode and decode so $ref targets line up) ----------

function propPath(parent: string, key: string): string {
  return IDENTIFIER.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

const indexPath = (parent: string, i: number): string => `${parent}[${i}]`;
const mapKeyPath = (parent: string, i: number): string => `${parent}[map:${i}:key]`;
const mapValuePath = (parent: string, i: number): string => `${parent}[map:${i}:value]`;
const setItemPath = (parent: string, i: number): string => `${parent}[set:${i}]`;

// ---------- encode ----------

export function encode(value: unknown): Encoded {
  return encodeAt(value, ROOT, new Map());
}

function encodeAt(value: unknown, path: string, ancestors: Ancestors): Encoded {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return encodeNumber(value);
    case 'undefined':
      return { $u: 1 };
    case 'bigint':
      return { $big: value.toString() };
    case 'symbol':
      return { $sym: value.description ?? '' };
    case 'function':
      return { $fn: value.name || 'anonymous' };
    default:
      return value === null ? null : encodeObject(value as object, path, ancestors);
  }
}

function encodeNumber(n: number): Encoded {
  if (Number.isNaN(n)) return { $n: 'NaN' };
  if (n === Infinity) return { $n: 'Infinity' };
  if (n === -Infinity) return { $n: '-Infinity' };
  if (Object.is(n, -0)) return { $n: '-0' };
  return n;
}

function encodeObject(obj: object, path: string, ancestors: Ancestors): Encoded {
  const ancestorPath = ancestors.get(obj);
  if (ancestorPath !== undefined) return { $ref: ancestorPath };
  ancestors.set(obj, path);
  try {
    return encodeContainer(obj, path, ancestors);
  } catch (error) {
    return encodeThrown(error); // e.g. a Proxy whose traps throw
  } finally {
    ancestors.delete(obj);
  }
}

function encodeContainer(obj: object, path: string, ancestors: Ancestors): Encoded {
  if (Array.isArray(obj)) return encodeArray(obj, path, ancestors);
  if (obj instanceof Date) return { $date: Number.isNaN(obj.getTime()) ? 'Invalid' : obj.toISOString() };
  if (obj instanceof RegExp) return { $re: obj.source, flags: obj.flags };
  if (obj instanceof Map) return encodeMap(obj, path, ancestors);
  if (obj instanceof Set) return encodeSet(obj, path, ancestors);
  if (ArrayBuffer.isView(obj)) return encodeBytes(Buffer.from(obj.buffer, obj.byteOffset, obj.byteLength), ctorName(obj));
  if (obj instanceof ArrayBuffer) return encodeBytes(Buffer.from(obj), 'ArrayBuffer');
  if (isError(obj)) return encodeError(obj);
  if (types.isModuleNamespaceObject(obj)) return encodeNamespace(obj, path, ancestors);
  if (isPlainObject(obj)) return encodePlain(obj, path, ancestors);
  if (obj instanceof URL) return { $class: 'URL', props: { href: obj.href } };
  if (obj instanceof URLSearchParams) return { $class: 'URLSearchParams', props: { value: obj.toString() } };
  if (isBoxedPrimitive(obj)) return { $boxed: encodeAt(obj.valueOf(), path, ancestors) };
  if (isOpaque(obj)) return { $opaque: ctorName(obj) };
  const { props, desc } = encodePropsWithDesc(obj, path, ancestors);
  return Object.keys(desc).length > 0
    ? { $class: ctorName(obj), props, $desc: desc }
    : { $class: ctorName(obj), props };
}

function isBoxedPrimitive(obj: object): obj is { valueOf(): unknown } {
  return obj instanceof Number || obj instanceof String || obj instanceof Boolean
    || obj instanceof BigInt || obj instanceof Symbol;
}

/**
 * Instances whose state is invisible to own string props (Promise, Weak*, or classes exposing
 * state only through prototype getters). Encoding them as empty `$class` would make different
 * values compare equal, so they get an explicit opaque tag instead.
 */
function isOpaque(obj: object): boolean {
  if (obj instanceof Promise || obj instanceof WeakMap || obj instanceof WeakSet || obj instanceof WeakRef) return true;
  return Object.getOwnPropertyNames(obj).length === 0 && prototypeChainHasGetters(obj);
}

function prototypeChainHasGetters(obj: object): boolean {
  for (let proto = Object.getPrototypeOf(obj) as object | null; proto !== null && !isObjectPrototype(proto); proto = Object.getPrototypeOf(proto) as object | null) {
    if (Object.values(Object.getOwnPropertyDescriptors(proto)).some((d) => d.get !== undefined)) return true;
  }
  return false;
}

/** `Object.prototype` from any realm (it is the only prototype-less prototype in a normal chain). */
function isObjectPrototype(proto: object): boolean {
  return proto === Object.prototype || Object.getPrototypeOf(proto) === null;
}

function encodeArray(arr: readonly unknown[], path: string, ancestors: Ancestors): Encoded[] {
  return Array.from({ length: arr.length }, (_, i): Encoded =>
    i in arr ? encodeProp(arr, String(i), indexPath(path, i), ancestors) : { $hole: 1 },
  );
}

function encodeMap(map: Map<unknown, unknown>, path: string, ancestors: Ancestors): Encoded {
  const entries = [...map].map(([k, v], i): Encoded => [
    encodeAt(k, mapKeyPath(path, i), ancestors),
    encodeAt(v, mapValuePath(path, i), ancestors),
  ]);
  return { $map: entries };
}

function encodeSet(set: Set<unknown>, path: string, ancestors: Ancestors): Encoded {
  return { $set: [...set].map((item, i) => encodeAt(item, setItemPath(path, i), ancestors)) };
}

function encodeBytes(bytes: Buffer, type: string): Encoded {
  return { $bytes: bytes.toString('base64'), type };
}

const UNREADABLE = '<unreadable>';

function encodeError(error: Error): Encoded {
  return { $err: readString(() => error.name, 'Error'), message: readString(() => error.message, UNREADABLE) };
}

/** Encodes a value caught from a throwing getter/trap; must itself never throw. */
function encodeThrown(thrown: unknown): Encoded {
  try {
    return isError(thrown) ? encodeError(thrown) : { $err: 'Error', message: readString(() => thrown, UNREADABLE) };
  } catch {
    return { $err: 'Error', message: UNREADABLE };
  }
}

/** `String(read())`, or `fallback` if reading or stringifying throws. */
function readString(read: () => unknown, fallback: string): string {
  try {
    return String(read());
  } catch {
    return fallback;
  }
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function encodeNamespace(obj: object, path: string, ancestors: Ancestors): Encoded {
  const props: EncodedObject = {};
  for (const key of Object.keys(obj)) defineOwn(props, key, encodeProp(obj, key, propPath(path, key), ancestors));
  return Object.keys(props).some((k) => k.startsWith('$')) ? { $obj: props } : props;
}

function encodePlain(obj: object, path: string, ancestors: Ancestors): Encoded {
  const nullProto = Object.getPrototypeOf(obj) === null;
  const { props, desc } = encodePropsWithDesc(obj, path, ancestors);
  const hasDollar = Object.keys(props).some((k) => k.startsWith('$'));
  const hasDesc = Object.keys(desc).length > 0;
  if (!hasDollar && !hasDesc && !nullProto) return props;
  return {
    $obj: props,
    ...(hasDesc ? { $desc: desc } : {}),
    ...(nullProto ? { $nullproto: 1 } : {}),
  };
}

/** Own string-keyed properties (including non-enumerable) and any non-default descriptors, in property order. */
function encodePropsWithDesc(
  obj: object, path: string, ancestors: Ancestors,
): { props: EncodedObject; desc: Record<string, EncodedObject> } {
  const props: EncodedObject = {};
  const desc: Record<string, EncodedObject> = {};
  for (const key of Object.getOwnPropertyNames(obj)) {
    defineOwn(props, key, encodeProp(obj, key, propPath(path, key), ancestors));
    let d: PropertyDescriptor | undefined;
    try {
      d = Object.getOwnPropertyDescriptor(obj, key);
    } catch {
      // Proxy trap threw; keep default descriptor
    }
    if (d === undefined) continue;
    if (!('value' in d)) {
      defineOwn(desc, key, {
        e: Boolean(d.enumerable),
        c: Boolean(d.configurable),
        get: typeof d.get === 'function',
        set: typeof d.set === 'function',
      });
    } else if (!d.enumerable || !d.writable || !d.configurable) {
      defineOwn(desc, key, { e: Boolean(d.enumerable), w: Boolean(d.writable), c: Boolean(d.configurable) });
    }
  }
  return { props, desc };
}

function encodeProp(obj: object, key: string, path: string, ancestors: Ancestors): Encoded {
  let value: unknown;
  try {
    value = (obj as Record<string, unknown>)[key];
  } catch (error) {
    return encodeThrown(error);
  }
  return encodeAt(value, path, ancestors);
}

function isError(value: unknown): value is Error {
  return value instanceof Error || Object.prototype.toString.call(value) === '[object Error]';
}

/** Prototype is null or an `Object.prototype` (from any realm). */
function isPlainObject(obj: object): boolean {
  const proto: unknown = Object.getPrototypeOf(obj);
  return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
}

function ctorName(obj: object): string {
  const proto = Object.getPrototypeOf(obj) as { constructor?: unknown } | null;
  const ctor = proto?.constructor;
  return typeof ctor === 'function' && ctor.name ? ctor.name : 'anonymous';
}

// ---------- decode ----------

/** Rebuilds a JS value from its encoding. Functions become named no-op stubs; class instances become plain objects. */
export function decode(e: Encoded): unknown {
  return decodeAt(e, ROOT, new Map());
}

function decodeAt(e: Encoded, path: string, refs: Refs): unknown {
  if (e === null || typeof e !== 'object') return e;
  if (Array.isArray(e)) return decodeArray(e, path, refs);
  return decodeObject(e, path, refs);
}

function decodeArray(items: readonly Encoded[], path: string, refs: Refs): unknown[] {
  const out: unknown[] = new Array(items.length);
  refs.set(path, out);
  items.forEach((item, i) => {
    if (!isHole(item)) out[i] = decodeAt(item, indexPath(path, i), refs);
  });
  return out;
}

function isHole(item: Encoded): boolean {
  return item !== null && typeof item === 'object' && !Array.isArray(item) && Object.hasOwn(item, '$hole');
}

function decodeObject(o: EncodedObject, path: string, refs: Refs): unknown {
  if (Object.hasOwn(o, '$obj')) return decodePlain(asObject(o.$obj), path, refs, asDesc(o.$desc), o.$nullproto === 1);
  if (Object.hasOwn(o, '$class')) return decodePlain(asObject(o.props), path, refs, asDesc(o.$desc), false);
  const tag = Object.keys(o).find((k) => k.startsWith('$'));
  switch (tag) {
    case '$u': case '$hole': return undefined;
    case '$n': return Number(o.$n);
    case '$big': return BigInt(text(o.$big));
    case '$date': return o.$date === 'Invalid' ? new Date(NaN) : new Date(text(o.$date));
    case '$re': return new RegExp(text(o.$re), text(o.flags));
    case '$map': return decodeMap(o.$map, path, refs);
    case '$set': return decodeSet(o.$set, path, refs);
    case '$bytes': return decodeBytes(text(o.$bytes), text(o.type));
    case '$err': return decodeError(text(o.$err), text(o.message));
    case '$fn': return namedStub(text(o.$fn));
    case '$sym': return Symbol(text(o.$sym));
    case '$ref': return refs.get(text(o.$ref));
    case '$boxed': return Object(decodeAt(o.$boxed ?? null, path, refs));
    case '$opaque': return {};
    default: return decodePlain(o, path, refs);
  }
}

function asDesc(e: Encoded | undefined): Record<string, EncodedObject> {
  if (e === null || typeof e !== 'object' || Array.isArray(e)) return {};
  const out: Record<string, EncodedObject> = {};
  for (const key of Object.keys(e)) {
    const entry = (e as EncodedObject)[key];
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) defineOwn(out, key, entry);
  }
  return out;
}

function decodePlain(
  o: EncodedObject, path: string, refs: Refs, desc: Record<string, EncodedObject> = {}, nullProto = false,
): Record<string, unknown> {
  const out: Record<string, unknown> = nullProto ? Object.create(null) as Record<string, unknown> : {};
  refs.set(path, out);
  for (const key of Object.keys(o)) {
    const val = decodeAt(o[key], propPath(path, key), refs);
    const d = Object.hasOwn(desc, key) ? desc[key] : undefined;
    if (d !== undefined && ('get' in d || 'set' in d)) {
      Object.defineProperty(out, key, {
        enumerable: Boolean(d.e),
        configurable: Boolean(d.c),
        get: d.get ? () => val : undefined,
        set: d.set ? () => {} : undefined,
      });
    } else if (d !== undefined) {
      Object.defineProperty(out, key, {
        value: val,
        writable: Boolean(d.w),
        enumerable: Boolean(d.e),
        configurable: Boolean(d.c),
      });
    } else {
      // defineProperty so a "__proto__" key stays an own property instead of setting the prototype
      defineOwn(out, key, val);
    }
  }
  return out;
}

function decodeMap(entries: Encoded, path: string, refs: Refs): Map<unknown, unknown> {
  const out = new Map<unknown, unknown>();
  refs.set(path, out);
  asArray(entries).forEach((entry, i) => {
    const [k = null, v = null] = asArray(entry);
    out.set(decodeAt(k, mapKeyPath(path, i), refs), decodeAt(v, mapValuePath(path, i), refs));
  });
  return out;
}

function decodeSet(items: Encoded, path: string, refs: Refs): Set<unknown> {
  const out = new Set<unknown>();
  refs.set(path, out);
  asArray(items).forEach((item, i) => out.add(decodeAt(item, setItemPath(path, i), refs)));
  return out;
}

function decodeBytes(base64: string, type: string): unknown {
  const buf = Buffer.from(base64, 'base64');
  if (type === 'Buffer') return buf;
  const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  if (type === 'ArrayBuffer') return bytes;
  if (type === 'DataView') return new DataView(bytes);
  const ctor = (globalThis as Record<string, unknown>)[type];
  if (typeof ctor === 'function' && Object.getPrototypeOf(ctor.prototype) === TYPED_ARRAY_PROTO) {
    return new (ctor as new (b: ArrayBuffer) => unknown)(bytes);
  }
  return new Uint8Array(bytes);
}

function decodeError(name: string, message: string): Error {
  const Ctor = Object.hasOwn(ERROR_CTORS, name) ? ERROR_CTORS[name] : Error;
  const error = new Ctor(message);
  if (error.name !== name) error.name = name;
  return error;
}

function namedStub(name: string): () => undefined {
  return Object.defineProperty(() => undefined, 'name', { value: name });
}

function text(e: Encoded | undefined): string {
  return typeof e === 'string' ? e : String(e ?? '');
}

function asArray(e: Encoded | undefined): Encoded[] {
  return Array.isArray(e) ? e : [];
}

function asObject(e: Encoded | undefined): EncodedObject {
  return e !== null && typeof e === 'object' && !Array.isArray(e) ? e : {};
}

// ---------- comparison ----------

/** Structural equality; object keys compare order-insensitively, arrays in order. */
export function equalEncoded(a: Encoded, b: Encoded): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => equalEncoded(x, b[i]));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && equalEncoded(a[k], b[k]));
}

export function outcomesEqual(a: Outcome, b: Outcome): boolean {
  switch (a.kind) {
    case 'return':
      return b.kind === 'return' && equalEncoded(a.value, b.value) && equalEncoded(a.argsAfter, b.argsAfter);
    case 'throw':
      return b.kind === 'throw' && a.name === b.name && a.message === b.message;
    case 'unsupported':
      return b.kind === 'unsupported' && a.reason === b.reason;
    case 'nondeterministic':
      return b.kind === 'nondeterministic';
  }
}
