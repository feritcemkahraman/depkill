// R43: holdout inputs — real recorded calls with exactly one argument nudged, from a seeded PRNG. They stay close to
// how the project uses the package, but were never recorded, so a replacement cannot have them in a lookup table.
import type { Case, CaseInput, Encoded } from '../types.js';

/** Cap on holdout cases, and how many per real case below the cap. */
export const MAX_HOLDOUT = 60;
export const HOLDOUT_PER_REAL = 6;
/** Draws per wanted case before giving up (duplicates and recorded tuples are skipped). */
const ATTEMPTS_PER_CASE = 25;
const ALPHABET = [...'abcdefghijklmnopqrstuvwxyz0123456789'];

export type Rng = () => number;

/** mulberry32: a small deterministic PRNG over [0, 1). */
export function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
const intBetween = (rng: Rng, min: number, max: number): number => min + Math.floor(rng() * (max - min + 1));

type EncodedObject = { [key: string]: Encoded };
const isObject = (value: Encoded): value is EncodedObject => value !== null && typeof value === 'object' && !Array.isArray(value);
/** A plain object as encoded by serialize.ts: no `$`-tagged keys (tags mark undefined, Map, Date, functions…). */
const isPlain = (value: EncodedObject): boolean => Object.keys(value).every((key) => !key.startsWith('$'));
/** An escaped plain object (`{ $obj: {...}, $desc?: {...}, $nullproto?: 1 }`). */
const isEscapedPlain = (value: EncodedObject): boolean => Object.hasOwn(value, '$obj') && isObject(value.$obj)
  && Object.keys(value).every((key) => key === '$obj' || key === '$desc' || key === '$nullproto');

/** Whether `perturbValue` can change `value`. */
export function perturbable(value: Encoded): boolean {
  if (typeof value === 'string') return value !== '';
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.some(perturbable);
  if (!isObject(value)) return false;
  if (isPlain(value)) return Object.values(value).some(perturbable);
  return isEscapedPlain(value) && Object.values(value.$obj as EncodedObject).some(perturbable);
}

function perturbNumber(rng: Rng, n: number): number {
  const delta = rng() < 0.5 ? 1 : intBetween(rng, 2, 10);
  const next = rng() < 0.5 ? n - delta : n + delta;
  return Object.is(next, -0) ? 0 : next;
}

/**
 * One edit of `s` over its own characters plus [a-z0-9]. R47: a string of at most one character is a "char"
 * parameter (a fill, a separator): only replaced, never grown or emptied. The empty string is not perturbable.
 */
function perturbString(rng: Rng, s: string): string {
  const chars = [...s];
  const alphabet = [...new Set([...chars, ...ALPHABET])];
  const ops = chars.length <= 1 ? ['replace'] : ['replace', 'insert', 'delete'];
  const op = pick(rng, ops);
  if (op === 'insert') {
    const at = intBetween(rng, 0, chars.length);
    return [...chars.slice(0, at), pick(rng, alphabet), ...chars.slice(at)].join('');
  }
  const at = intBetween(rng, 0, chars.length - 1);
  if (op === 'delete') return [...chars.slice(0, at), ...chars.slice(at + 1)].join('');
  const others = alphabet.filter((c) => c !== chars[at]);
  return [...chars.slice(0, at), pick(rng, others), ...chars.slice(at + 1)].join('');
}

/** `value` with exactly one leaf changed; `value` must be perturbable. */
export function perturbValue(rng: Rng, value: Encoded): Encoded {
  if (typeof value === 'number') return perturbNumber(rng, value);
  if (typeof value === 'string') return perturbString(rng, value);
  if (typeof value === 'boolean') return !value;
  if (Array.isArray(value)) {
    const at = pick(rng, value.flatMap((item, i) => (perturbable(item) ? [i] : [])));
    return value.map((item, i) => (i === at ? perturbValue(rng, item) : item));
  }
  const obj = value as EncodedObject;
  // An escaped plain object (`{ $obj: {...}, $desc?, $nullproto? }`) is perturbed inside `$obj`, keeping metadata.
  return isPlain(obj) ? perturbEntries(rng, obj) : { ...obj, $obj: perturbEntries(rng, obj.$obj as EncodedObject) };
}

function perturbEntries(rng: Rng, obj: EncodedObject): EncodedObject {
  const key = pick(rng, Object.keys(obj).filter((k) => perturbable(obj[k]!)));
  return { ...obj, [key]: perturbValue(rng, obj[key]!) };
}

const argsKey = (args: Encoded[]): string => JSON.stringify(args);

/**
 * Up to min(60, 6 × real cases) holdout inputs (ids `holdout-1…`): a real case drawn at random, one perturbable
 * argument perturbed. Deduplicated by export id + encoded args; args equal to any recorded case's args are skipped.
 * Deterministic for a given seed.
 */
export function generateHoldoutInputs(real: Case[], recorded: Case[], seed: number): CaseInput[] {
  const wanted = Math.min(MAX_HOLDOUT, HOLDOUT_PER_REAL * real.length);
  const bases = real.filter((c) => c.args.some(perturbable));
  const recordedArgs = new Set(recorded.map((c) => argsKey(c.args)));
  const seen = new Set<string>();
  const out: CaseInput[] = [];
  const rng = mulberry32(seed);
  for (let attempt = 0; bases.length > 0 && out.length < wanted && attempt < wanted * ATTEMPTS_PER_CASE; attempt++) {
    const base = pick(rng, bases);
    const at = pick(rng, base.args.flatMap((arg, i) => (perturbable(arg) ? [i] : [])));
    const args = base.args.map((arg, i) => (i === at ? perturbValue(rng, arg) : arg));
    const key = argsKey(args);
    if (recordedArgs.has(key) || seen.has(`${base.exportId}\0${key}`)) continue;
    seen.add(`${base.exportId}\0${key}`);
    out.push({ id: `holdout-${out.length + 1}`, exportId: base.exportId, source: 'generated', args });
  }
  return out;
}
