import { EventEmitter } from 'node:events';
import { Stream } from 'node:stream';

import type { Encoded } from '../types.js';

/**
 * Checks run inside the child on raw results before they become evidence: values whose behaviour lives in
 * events, streams, timers or hidden state cannot be compared by their encoding.
 */

const MAX_VISITS = 10_000;
const TIMER_CTORS: unknown[] = (() => {
  const timeout = setTimeout(() => {}, 0);
  const immediate = setImmediate(() => {});
  clearTimeout(timeout);
  clearImmediate(immediate);
  return [timeout.constructor, immediate.constructor];
})();

function isPlain(obj: object): boolean {
  const proto: unknown = Object.getPrototypeOf(obj);
  return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
}

function hasMethods(obj: object, names: string[]): boolean {
  return names.every((name) => typeof (obj as Record<string, unknown>)[name] === 'function');
}

/** Why `obj` itself is a live object (stream, emitter, timer), or null. Duck typing only for class instances. */
function liveKind(obj: object): string | null {
  if (TIMER_CTORS.includes(obj.constructor) || (!isPlain(obj) && hasMethods(obj, ['ref', 'unref', 'hasRef', 'refresh']))) {
    return 'a timer';
  }
  if (obj instanceof Stream || (!isPlain(obj) && hasMethods(obj, ['pipe']))) return 'a stream';
  if (obj instanceof EventEmitter || (!isPlain(obj) && hasMethods(obj, ['on', 'emit']))) return 'an EventEmitter';
  return null;
}

function children(obj: object): unknown[] {
  if (obj instanceof Map) return [...obj.keys(), ...obj.values()];
  if (obj instanceof Set) return [...obj];
  if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) return [];
  const keys = Array.isArray(obj)
    ? Object.getOwnPropertyNames(obj).filter((key) => key !== 'length')
    : Object.getOwnPropertyNames(obj);
  return keys.map((key) => {
    try {
      return (obj as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  });
}

/**
 * Unsupported reason when `value` is, or contains, a stream / EventEmitter / timer (e.g. `returns a stream`),
 * else null. Walks arrays, plain objects, Map/Set and class instance own properties; functions are skipped.
 * Throwing getters or proxies end the walk for that object only.
 */
export function liveValueReason(value: unknown, what: 'returns' | 'leaves in its arguments'): string | null {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0 && seen.size < MAX_VISITS) {
    const current = stack.pop();
    if (current === null || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    try {
      const kind = liveKind(current);
      if (kind !== null) return `${what} ${kind}`;
      for (const child of children(current)) stack.push(child);
    } catch {
      // unreadable object: the encoder records it as an error value
    }
  }
  return null;
}

/** Values of a props map (`$obj` / `$class.props`), whose keys are user data rather than tags. */
function findInProps(props: Encoded | undefined, tag: string): string | null {
  if (props === null || typeof props !== 'object' || Array.isArray(props)) return null;
  for (const value of Object.values(props)) {
    const found = findTag(value, tag);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Value (as a string) of the first `tag` (`$opaque`, `$fn`, ...) anywhere in an encoding, or null.
 * Keys inside `$obj` and `$class.props` maps are user data, so only their values are searched.
 */
export function findTag(e: Encoded, tag: string): string | null {
  if (e === null || typeof e !== 'object') return null;
  if (Array.isArray(e)) {
    for (const item of e) {
      const found = findTag(item, tag);
      if (found !== null) return found;
    }
    return null;
  }
  if (Object.hasOwn(e, '$obj')) return findInProps(e.$obj, tag);
  if (Object.hasOwn(e, '$class')) return findInProps(e.props, tag);
  if (Object.hasOwn(e, tag)) return String(e[tag]);
  return findInProps(e, tag);
}

/** Constructor name of the first `$opaque` tag anywhere in an encoding (ruling R8), or null. */
export function opaqueCtor(e: Encoded): string | null {
  return findTag(e, '$opaque');
}
