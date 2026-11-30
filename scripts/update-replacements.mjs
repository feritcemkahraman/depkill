// Dev-only: refreshes data/module-replacements.json from the latest `module-replacements` npm package
// (e18e, MIT). Usage: node scripts/update-replacements.mjs
//
// Only talks to registry.npmjs.org. The tarball is integrity-checked and only its JSON manifests are read
// (nothing from it is executed). Package layout (v3.x): manifests/{native,micro-utilities,preferred}.json, each
// `{ mappings: { [module]: { replacements: string[], url? } }, replacements: { [id]: Replacement } }`.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const REGISTRY = 'https://registry.npmjs.org';
const PACKAGE = 'module-replacements';
const OUT = fileURLToPath(new URL('../data/module-replacements.json', import.meta.url));
const MAX_EXAMPLE = 120;

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

async function getTarball(url, integrity) {
  if (new URL(url).origin !== REGISTRY) throw new Error(`Refusing tarball outside ${REGISTRY}: ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const [algorithm, expected] = String(integrity).split('-', 2);
  if (algorithm !== 'sha512') throw new Error(`Unexpected integrity algorithm: ${integrity}`);
  const actual = createHash('sha512').update(bytes).digest('base64');
  if (actual !== expected) throw new Error(`Integrity mismatch for ${url}`);
  return bytes;
}

/** Regular files of a (gunzipped) tar archive: path without its first segment -> contents. */
function untar(buffer) {
  const files = new Map();
  for (let offset = 0; offset + 512 <= buffer.length;) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const size = Number.parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1) || '0';
    const prefix = field(345, 155);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const body = offset + 512;
    if (type === '0') files.set(name.split('/').slice(1).join('/'), buffer.subarray(body, body + size));
    offset = body + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** Single line of plain text: no control characters, collapsed whitespace. */
function clean(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function docUrl(url) {
  if (!url) return null;
  if (typeof url === 'string') return url;
  const bases = { mdn: 'https://developer.mozilla.org/en-US/docs/', node: 'https://nodejs.org/', e18e: 'https://e18e.dev/docs/replacements/' };
  return bases[url.type] ? `${bases[url.type]}${url.id}` : null;
}

function phrase(replacement) {
  switch (replacement.type) {
    case 'simple': {
      const example = String(replacement.example ?? '').split('\n').map(clean).find((line) => line !== '');
      if (!example) return clean(replacement.description);
      const short = example.length > MAX_EXAMPLE ? `${example.slice(0, MAX_EXAMPLE - 1)}…` : example;
      return `${clean(replacement.description)} Example: ${short}`;
    }
    case 'removal':
      return clean(replacement.description);
    case 'native':
      return replacement.description ? `Native: ${clean(replacement.description)}` : `Native: ${clean(replacement.id)}`;
    case 'documented':
      return `Use ${clean(replacement.replacementModule)}`;
    default:
      return null;
  }
}

function buildHints(manifests) {
  const replacements = Object.assign({}, ...manifests.map((m) => m.replacements ?? {}));
  const phrases = new Map();
  const urls = new Map();
  for (const manifest of manifests) {
    for (const [moduleName, mapping] of Object.entries(manifest.mappings ?? {})) {
      const list = phrases.get(moduleName) ?? [];
      for (const id of mapping.replacements ?? []) {
        const text = replacements[id] ? phrase(replacements[id]) : null;
        if (text && !list.includes(text)) list.push(text);
      }
      phrases.set(moduleName, list);
      const url = docUrl(mapping.url);
      if (url && !urls.has(moduleName)) urls.set(moduleName, url);
    }
  }
  const hints = {};
  for (const name of [...phrases.keys()].sort()) {
    const list = phrases.get(name);
    if (list.length === 0) continue;
    const url = urls.get(name);
    hints[name] = `${list.join(' | ')}${url ? ` See: ${url}` : ''}`;
  }
  return hints;
}

const latest = await getJson(`${REGISTRY}/${PACKAGE}/latest`);
if (latest.license !== 'MIT') throw new Error(`${PACKAGE}@${latest.version} license is ${latest.license}, expected MIT`);
const files = untar(gunzipSync(await getTarball(latest.dist.tarball, latest.dist.integrity)));
const pkg = JSON.parse(files.get('package.json').toString('utf8'));
if (pkg.license !== 'MIT') throw new Error(`Tarball package.json license is ${pkg.license}, expected MIT`);
const repoField = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
const repository = clean(repoField ?? 'https://github.com/e18e/module-replacements').replace(/^git\+/, '').replace(/\.git$/, '');
const copyright = clean((files.get('LICENSE')?.toString('utf8') ?? '').split('\n').find((line) => /^Copyright/i.test(line)) ?? '');
const manifestNames = [...files.keys()].filter((name) => /^manifests\/[^/]+\.json$/.test(name)).sort();
if (manifestNames.length === 0) throw new Error(`No manifests/*.json in ${PACKAGE}@${latest.version}; package layout changed`);
const hints = buildHints(manifestNames.map((name) => JSON.parse(files.get(name).toString('utf8'))));

const out = {
  _source: `${PACKAGE}@${latest.version} (${manifestNames.join(', ')}), ${repository}`,
  _license: `MIT License. ${copyright}`.trim(),
  ...hints,
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
process.stdout.write(`Wrote ${Object.keys(hints).length} hints from ${PACKAGE}@${latest.version} to ${OUT}\n`);
