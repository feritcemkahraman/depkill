// `node agent-inputs.js <inputs.mjs> <out.json>`: loads an agent-written inputs module in its own process
// (fresh module cache, project code isolated from depkill) and writes `{ inputs }` or `{ error }` as JSON.
// Arguments are encoded here so non-JSON values (undefined, NaN, -0, Map, ...) survive.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { encode } from '../serialize.js';
import type { Encoded } from '../types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function load(file: string): Promise<{ inputs: Record<string, Encoded[][]> } | { error: string }> {
  let mod: { default?: unknown };
  try {
    mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  } catch (error) {
    return { error: `cannot load: ${error instanceof Error ? error.message : String(error)}` };
  }
  const table = mod.default;
  if (!isRecord(table)) return { error: 'the default export must be an object mapping export ids to argument lists' };
  const inputs: Record<string, Encoded[][]> = {};
  for (const [exportId, lists] of Object.entries(table)) {
    if (!Array.isArray(lists) || !lists.every((args) => Array.isArray(args))) {
      return { error: `"${exportId}" must be an array of argument arrays, e.g. [['a', 1], ['b', 2]]` };
    }
    inputs[exportId] = lists.map((args: unknown[]) => encode(args) as Encoded[]);
  }
  return { inputs };
}

const [file, out] = process.argv.slice(2);
if (file === undefined || out === undefined) {
  process.stderr.write('usage: agent-inputs.js <inputs.mjs> <out.json>\n');
  process.exit(2);
}
writeFileSync(out, JSON.stringify(await load(file)));
process.exit(0);
