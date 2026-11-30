import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode, equalEncoded, outcomesEqual } from '../src/serialize.js';
import type { Outcome } from '../src/types.js';

test('encodes special numbers', () => {
  assert.deepEqual(encode(-0), { $n: '-0' });
  assert.equal(encode(0), 0);
  assert.deepEqual(encode(NaN), { $n: 'NaN' });
  assert.deepEqual(encode(Infinity), { $n: 'Infinity' });
  assert.deepEqual(encode(-Infinity), { $n: '-Infinity' });
});

test('encodes primitives and built-ins as tagged forms', () => {
  assert.deepEqual(encode(undefined), { $u: 1 });
  assert.deepEqual(encode(10n), { $big: '10' });
  assert.deepEqual(encode(new Date(0)), { $date: '1970-01-01T00:00:00.000Z' });
  assert.deepEqual(encode(new Date(NaN)), { $date: 'Invalid' });
  assert.deepEqual(encode(/a/gi), { $re: 'a', flags: 'gi' });
  assert.deepEqual(encode(new Map([[1, 'a']])), { $map: [[1, 'a']] });
  assert.deepEqual(encode(new Set([1])), { $set: [1] });
  assert.deepEqual(encode(Buffer.from('hi')), { $bytes: 'aGk=', type: 'Buffer' });
  assert.deepEqual(encode(new Uint8Array([104, 105])), { $bytes: 'aGk=', type: 'Uint8Array' });
  assert.deepEqual(encode(new TypeError('x')), { $err: 'TypeError', message: 'x' });
  assert.deepEqual(encode(function foo() {}), { $fn: 'foo' });
  assert.deepEqual(encode(Symbol('s')), { $sym: 's' });
});

test('encodes anonymous functions with a placeholder name', () => {
  const fns = [(() => () => 1)()];
  assert.deepEqual(encode(fns[0]), { $fn: 'anonymous' });
});

test('encodes circular references without throwing', () => {
  const o: Record<string, unknown> = { a: 1 };
  o.self = o;
  assert.deepEqual(encode(o), { a: 1, self: { $ref: '$' } });
});

test('encodes nested circular references with their path', () => {
  const inner: Record<string, unknown> = {};
  const outer = { list: [inner] };
  inner.back = outer.list;
  assert.deepEqual(encode(outer), { list: [{ back: { $ref: '$.list' } }] });
});

test('repeated non-circular references are encoded in full', () => {
  const shared = { v: 1 };
  assert.deepEqual(encode([shared, shared]), [{ v: 1 }, { v: 1 }]);
});

test('encodes class instances with own enumerable props', () => {
  class P {
    x = 1;
  }
  assert.deepEqual(encode(new P()), { $class: 'P', props: { x: 1 } });
});

test('encodes sparse array holes', () => {
  const sparse = [1, , 3];
  assert.deepEqual(encode(sparse), [1, { $hole: 1 }, 3]);
});

test('encodes a property whose getter throws instead of throwing', () => {
  const o = {
    get boom(): never {
      throw new RangeError('nope');
    },
  };
  assert.deepEqual(encode(o), {
    $obj: { boom: { $err: 'RangeError', message: 'nope' } },
    $desc: { boom: { e: true, c: true, get: true, set: false } },
  });
});

test('encodes an Error whose name and message getters throw', () => {
  const err = new Error('x');
  Object.defineProperty(err, 'name', { get() { throw new Error('no'); } });
  Object.defineProperty(err, 'message', { get() { throw new Error('no'); } });
  assert.deepEqual(encode(err), { $err: 'Error', message: '<unreadable>' });
  const o = {
    get boom(): never {
      throw { toString(): never { throw new Error('no'); } };
    },
  };
  assert.deepEqual(encode(o), {
    $obj: { boom: { $err: 'Error', message: '<unreadable>' } },
    $desc: { boom: { e: true, c: true, get: true, set: false } },
  });
});

test('encodes URL and URLSearchParams by their string state', () => {
  assert.deepEqual(encode(new URL('http://a/')), { $class: 'URL', props: { href: 'http://a/' } });
  assert.equal(equalEncoded(encode(new URL('http://a')), encode(new URL('http://b'))), false);
  assert.deepEqual(encode(new URLSearchParams('q=1')), { $class: 'URLSearchParams', props: { value: 'q=1' } });
});

test('encodes boxed primitives by their value and decodes them back boxed', () => {
  assert.deepEqual(encode(new Number(1)), { $boxed: 1 });
  assert.equal(equalEncoded(encode(new Number(1)), encode(new Number(2))), false);
  assert.deepEqual(encode(new String('s')), { $boxed: 's' });
  assert.deepEqual(encode(Object(1n)), { $boxed: { $big: '1' } });
  const back = decode(encode(new Number(-0)));
  assert.equal(typeof back, 'object');
  assert.ok(Object.is((back as number).valueOf(), -0));
});

test('encodes opaque instances by constructor name', () => {
  assert.deepEqual(encode(Promise.resolve(1)), { $opaque: 'Promise' });
  assert.deepEqual(encode(new WeakMap()), { $opaque: 'WeakMap' });
  assert.deepEqual(encode(new WeakSet()), { $opaque: 'WeakSet' });
  assert.deepEqual(encode(new WeakRef({})), { $opaque: 'WeakRef' });
  class Hidden {
    #v = 1;
    get v(): number {
      return this.#v;
    }
  }
  assert.deepEqual(encode(new Hidden()), { $opaque: 'Hidden' });
  class E {}
  assert.deepEqual(encode(new E()), { $class: 'E', props: {} });
  assert.deepEqual(decode({ $opaque: 'Promise' }), {});
});

test('escapes plain objects with $-prefixed keys', () => {
  assert.deepEqual(encode({ $u: 1 }), { $obj: { $u: 1 } });
  assert.deepEqual(decode(encode({ $u: 1 })), { $u: 1 });
});

test('encodes object keys in insertion order', () => {
  assert.deepEqual(Object.keys(encode({ b: 1, a: 2 }) as object), ['b', 'a']);
});

test('does not mutate its input', () => {
  const input = { a: [1, 2], m: new Map([['k', 1]]) };
  encode(input);
  assert.deepEqual(input, { a: [1, 2], m: new Map([['k', 1]]) });
});

test('round-trips values through decode', () => {
  const values = [1, 'a', null, undefined, NaN, -0, new Date(5), new Map([['k', [1]]]), new Set(['s']), Buffer.from('x')];
  assert.deepEqual(decode(encode(values)), values);
});

test('round-trips holes, bigints, regexps, errors and circular objects', () => {
  const decodedSparse = decode(encode([1, , 3])) as unknown[];
  assert.equal(decodedSparse.length, 3);
  assert.equal(1 in decodedSparse, false);
  assert.equal(decode(encode(10n)), 10n);
  assert.deepEqual(decode(encode(/a/gi)), /a/gi);
  const err = decode(encode(new TypeError('x'))) as Error;
  assert.ok(err instanceof TypeError);
  assert.equal(err.message, 'x');
  const o: Record<string, unknown> = { a: 1 };
  o.self = o;
  const back = decode(encode(o)) as Record<string, unknown>;
  assert.equal(back.self, back);
});

test('decodes functions to named stubs and class instances to plain props', () => {
  const fn = decode({ $fn: 'cb' }) as () => unknown;
  assert.equal(typeof fn, 'function');
  assert.equal(fn.name, 'cb');
  assert.deepEqual(decode({ $class: 'P', props: { x: 1 } }), { x: 1 });
});

test('equalEncoded compares objects key-order-insensitively and arrays in order', () => {
  assert.equal(equalEncoded({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
  assert.equal(equalEncoded([1, 2], [2, 1]), false);
  assert.equal(equalEncoded({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(equalEncoded({ a: [1, { c: null }] }, { a: [1, { c: null }] }), true);
  assert.equal(equalEncoded(1, '1'), false);
  assert.equal(equalEncoded(null, {}), false);
  assert.equal(equalEncoded([], {}), false);
});

test('outcomesEqual compares outcomes by kind and payload', () => {
  const a: Outcome = { kind: 'throw', name: 'TypeError', message: 'x' };
  const b: Outcome = { kind: 'throw', name: 'TypeError', message: 'x' };
  const c: Outcome = { kind: 'throw', name: 'TypeError', message: 'y' };
  assert.equal(outcomesEqual(a, b), true);
  assert.equal(outcomesEqual(a, c), false);
  const r1: Outcome = { kind: 'return', value: { a: 1, b: 2 }, argsAfter: [1] };
  const r2: Outcome = { kind: 'return', value: { b: 2, a: 1 }, argsAfter: [1] };
  const r3: Outcome = { kind: 'return', value: { b: 2, a: 1 }, argsAfter: [2] };
  assert.equal(outcomesEqual(r1, r2), true);
  assert.equal(outcomesEqual(r1, r3), false);
  assert.equal(outcomesEqual(r1, a), false);
  assert.equal(outcomesEqual({ kind: 'nondeterministic' }, { kind: 'nondeterministic' }), true);
  assert.equal(outcomesEqual({ kind: 'unsupported', reason: 'timeout' }, { kind: 'unsupported', reason: 'timeout' }), true);
  assert.equal(outcomesEqual({ kind: 'unsupported', reason: 'timeout' }, { kind: 'unsupported', reason: 'native' }), false);
});

test('C2: encodes and round-trips non-default descriptors, accessors, and null prototypes', () => {
  // Ordinary plain objects keep the compact unescaped encoding.
  assert.deepEqual(encode({ a: 1, b: 'x' }), { a: 1, b: 'x' });

  const obj: Record<string, unknown> = { plain: 1 };
  Object.defineProperty(obj, 'hidden', { value: 42, enumerable: false, writable: true, configurable: true });
  Object.defineProperty(obj, 'frozen', { value: 'ro', enumerable: true, writable: false, configurable: false });
  let backing = 'get-only';
  Object.defineProperty(obj, 'roGetter', {
    enumerable: true, configurable: true,
    get() { return backing; },
  });
  Object.defineProperty(obj, 'woSetter', {
    enumerable: false, configurable: false,
    set(_v: unknown) { backing = 'set'; },
  });
  Object.defineProperty(obj, 'rwAccessor', {
    enumerable: true, configurable: false,
    get() { return 99; },
    set(_v: unknown) {},
  });

  const encoded = encode(obj) as Record<string, unknown>;
  assert.ok('$obj' in encoded && '$desc' in encoded, JSON.stringify(encoded));
  assert.equal('$nullproto' in encoded, false);

  const decoded = decode(encoded as Parameters<typeof decode>[0]) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(decoded, 'plain'), { value: 1, writable: true, enumerable: true, configurable: true });
  assert.deepEqual(Object.getOwnPropertyDescriptor(decoded, 'hidden'), { value: 42, writable: true, enumerable: false, configurable: true });
  assert.deepEqual(Object.getOwnPropertyDescriptor(decoded, 'frozen'), { value: 'ro', writable: false, enumerable: true, configurable: false });

  const roDesc = Object.getOwnPropertyDescriptor(decoded, 'roGetter')!;
  assert.equal(typeof roDesc.get, 'function');
  assert.equal(roDesc.set, undefined);
  assert.equal(roDesc.enumerable, true);
  assert.equal(roDesc.configurable, true);
  assert.equal(decoded.roGetter, 'get-only');

  const woDesc = Object.getOwnPropertyDescriptor(decoded, 'woSetter')!;
  assert.equal(woDesc.get, undefined);
  assert.equal(typeof woDesc.set, 'function');
  assert.equal(woDesc.enumerable, false);
  assert.equal(woDesc.configurable, false);

  const rwDesc = Object.getOwnPropertyDescriptor(decoded, 'rwAccessor')!;
  assert.equal(typeof rwDesc.get, 'function');
  assert.equal(typeof rwDesc.set, 'function');
  assert.equal(rwDesc.enumerable, true);
  assert.equal(rwDesc.configurable, false);
  assert.equal(decoded.rwAccessor, 99);

  // Null-prototype objects preserve null prototype on decode and compare unequal to normal objects.
  const np = Object.assign(Object.create(null) as Record<string, unknown>, { k: 1 });
  const npEncoded = encode(np);
  assert.deepEqual(npEncoded, { $obj: { k: 1 }, $nullproto: 1 });
  assert.equal(Object.getPrototypeOf(decode(npEncoded)), null);
  assert.equal(equalEncoded(npEncoded, encode({ k: 1 })), false);

  // Descriptor differences are detected by equalEncoded.
  const plainHidden = { plain: 1, hidden: 42 };
  assert.equal(equalEncoded(encoded as Parameters<typeof equalEncoded>[0], encode(plainHidden)), false);

  // Circular reference inside a null-proto object with non-enumerable prop.
  const circ = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(circ, 'self', { value: circ, enumerable: false, writable: true, configurable: true });
  const circDecoded = decode(encode(circ)) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(circDecoded), null);
  assert.equal(circDecoded.self, circDecoded);
  assert.equal(Object.getOwnPropertyDescriptor(circDecoded, 'self')?.enumerable, false);

  // Class instances preserve non-default descriptors too.
  class WithHidden {
    x = 1;
    constructor() {
      Object.defineProperty(this, 'secret', { value: 's', enumerable: false, writable: false, configurable: false });
    }
  }
  const inst = decode(encode(new WithHidden())) as Record<string, unknown>;
  assert.deepEqual(Object.getOwnPropertyDescriptor(inst, 'secret'), { value: 's', writable: false, enumerable: false, configurable: false });
});
