// Regex import collector, used when the project has no TypeScript. Best effort: comments are blanked,
// keyword matches inside strings are rejected, and anything it cannot bind precisely becomes `*`.
import { emptyUse, lineIndex, namespaceBindingNames, requireBindingNames, type BindingUse, type RawImport, type Wanted } from './common.js';

interface Masked {
  /** Source with comments blanked (same length, newlines kept). */
  stripped: string;
  /** `stripped` with string, template and regex literal contents blanked too (delimiters kept). */
  code: string;
}

/** Tokens after which a `/` starts a regex literal rather than a division. */
const REGEX_PRECEDERS = new Set([
  ...'(,=:[!&|?{};+-*%<>~^',
  'return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await',
]);

/** Index just past the literal opened by `quote` at `start`, and whether it was closed. */
function literalEnd(text: string, start: number, quote: string): { end: number; closed: boolean } {
  let inClass = false;
  let end = start + 1;
  while (end < text.length) {
    const ch = text[end];
    if (ch === '\\') end += 2;
    else if (quote !== '`' && ch === '\n') return { end, closed: false }; // recover at end of line
    else if (quote === '/' && ch === '[') { inClass = true; end++; }
    else if (quote === '/' && ch === ']') { inClass = false; end++; }
    else if (ch === quote && !inClass) return { end: end + 1, closed: true };
    else end++;
  }
  return { end: text.length, closed: false };
}

/**
 * Tokenizes just enough JS to tell code from comments and literals. Fails safe: a template literal still
 * open at end of file (a stray backtick, e.g. in JSX text) is treated as plain text so it cannot hide imports.
 */
function mask(text: string): Masked {
  const stripped = text.split(''); // UTF-16 units, so indices match text[i]
  const code = text.split('');
  const blank = (from: number, to: number, both: boolean): void => {
    for (let k = from; k < to; k++) {
      if (text[k] === '\n' || text[k] === '\r') continue;
      code[k] = ' ';
      if (both) stripped[k] = ' ';
    }
  };
  let prev = ''; // last significant code token: a punctuation character or a whole word
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    let end = i + 1;
    if (c === '/' && next === '/') {
      while (end < text.length && text[end] !== '\n') end++;
      blank(i, end, true);
    } else if (c === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2);
      end = close === -1 ? text.length : close + 2;
      blank(i, end, true);
    } else if (c === '"' || c === "'" || c === '`' || (c === '/' && (prev === '' || REGEX_PRECEDERS.has(prev)))) {
      const literal = literalEnd(text, i, c);
      if (c === '`' && !literal.closed) {
        prev = c; // stray backtick: plain text, keep scanning right after it
      } else {
        end = Math.min(literal.end, text.length);
        blank(i + 1, literal.closed ? end - 1 : end, false);
        prev = c;
      }
    } else if (/[\w$]/.test(c)) {
      while (end < text.length && /[\w$]/.test(text[end])) end++;
      // A member name (`obj.in`, `x?.of`) is not a keyword: `/` after it is a division.
      prev = prev === '.' ? `.${text.slice(i, end)}` : text.slice(i, end);
    } else if (!/\s/.test(c)) {
      prev = c;
    }
    i = end;
  }
  return { stripped: stripped.join(''), code: code.join('') };
}

const ID = '[\\w$]+';
/** Not preceded by an identifier char or a member dot (`a.x`, `a?.x`); a spread `...x` still counts. */
const NOT_MEMBER = '(?<![\\w$])(?<!(?<!\\.\\.)\\.)';
const STATIC_IMPORT = /(?<![\w$.])import(?=[\s{*])([\w$*{}\s,]*?)\bfrom\s*(['"])([^'"\r\n]+)\2/g;
const SIDE_EFFECT_IMPORT = /(?<![\w$.])import\s*(['"])([^'"\r\n]+)\1/g;
const EXPORT_FROM = /(?<![\w$.])export\s*(type\s+)?(\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(['"])([^'"\r\n]+)\3/g;
// `typeof import('m')` is a type query (erased), not a dynamic import.
// A `,` may follow the specifier: import attributes (`import('m', { with })`) or a trailing comma.
const DYNAMIC_IMPORT = /(?<![\w$.])(?<!\btypeof\s*)import\s*\(\s*(['"`])([^'"`\r\n]+)\1\s*[,)]/g;
// The optional trailing comma is consumed so that what follows the call (`.foo`, `(...)`) is still seen.
const REQUIRE = /(?<![\w$.])require\s*\(\s*(['"`])([^'"`\r\n]+)\1\s*(?:,\s*)?\)/g;
/** `require.resolve('m'[, options])` / `import.meta.resolve('m')`: no export used, but still need the package. */
const REQUIRE_RESOLVE = /(?<![\w$.])require\s*\.\s*resolve\s*\(\s*(['"`])([^'"`\r\n]+)\1/g;
const IMPORT_META_RESOLVE = /(?<![\w$.])import\s*\.\s*meta\s*\.\s*resolve\s*\(\s*(['"`])([^'"`\r\n]+)\1/g;
/**
 * Fail-safe pass over the RAW text (no comment stripping, no literal mask, so lexer mistakes cannot hide anything):
 * an import keyword directly followed by a quoted specifier is reported even inside comments or literals.
 * Over-reporting beats missing an import.
 * A specifier in an ordinary string (`const s = 'pkg'`) never matches: the keyword must precede the quote.
 */
const SAFE_SPEC = String.raw`(['"\x60])([^'"\x60\r\n]+)\1`;
/**
 * Gap between keyword, `(`, `.`, `from` and the quote: whitespace, block comments, line comments.
 * A block comment body cannot contain `*\/`, so every gap has exactly one parse and matching stays linear.
 */
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n)*`;
const safe = (source: string): RegExp => new RegExp(String.raw`(?<![\w$.])${source}${SAFE_SPEC}`, 'g');
const SAFETY_PATTERNS: Array<[RegExp, string[]]> = [
  [safe(String.raw`require${GAP}\(${GAP}`), ['*']],
  [safe(String.raw`(?<!\btypeof\s*)import${GAP}\(${GAP}`), ['*']],
  [safe(String.raw`import${GAP}`), ['*']],
  [safe(String.raw`from${GAP}`), ['*']],
  [safe(String.raw`require${GAP}\.${GAP}resolve${GAP}\(${GAP}`), []],
  [safe(String.raw`import${GAP}\.${GAP}meta${GAP}\.${GAP}resolve${GAP}\(${GAP}`), []],
];

const escapeRe = (s: string): string => s.replace(/[$]/g, '\\$');

/** Collects every import of a wanted specifier in one file, in source order. */
export function collectWithFallback(text: string, wanted: Wanted): RawImport[] {
  const { stripped, code } = mask(text);
  const lineOf = lineIndex(text);
  const out: RawImport[] = [];
  const consumed = new Set<number>(); // start offsets of specifiers already reported

  const window = (from: number, to: number): string => stripped.slice(Math.max(0, from), to);

  /** Name-based use of a binding across the file (strings blanked, so literals do not count). */
  const useOf = (name: string): BindingUse => {
    const use = emptyUse();
    for (const m of code.matchAll(new RegExp(`${NOT_MEMBER}${escapeRe(name)}(?![\\w$])`, 'g'))) {
      const at = m.index;
      const after = window(at + name.length, at + name.length + 200);
      if (/\bas\s+$/.test(window(at - 8, at))) continue; // `* as name` / `{ x as name }` declarations
      if (/^\s*=(?![=>])/.test(after)) continue; // declaration or reassignment, not a use
      const prop = /^\s*\??\.\s*([\w$]+)/.exec(after) ?? /^\s*\[\s*(['"])([^'"\r\n]+)\1\s*\]/.exec(after);
      if (prop) use.props.add(prop[2] ?? prop[1]);
      else if (/^\s*\(/.test(after)) use.called = true;
      else use.bare = true;
    }
    return use;
  };

  const clauseNames = (clause: string): string[] => {
    const c = clause.trim();
    if (/^type\s+[\w${*]/.test(c)) return [];
    const names: string[] = [];
    const braces = /\{([^}]*)\}/.exec(c);
    for (const el of braces ? braces[1].split(',') : []) {
      const item = el.trim();
      if (item !== '' && !/^type\s/.test(item)) names.push(item.split(/\s+as\s+/)[0].trim());
    }
    for (const part of c.replace(/\{[^}]*\}/, '').split(',').map((p) => p.trim()).filter(Boolean)) {
      const ns = new RegExp(`^\\*\\s*as\\s+(${ID})$`).exec(part);
      names.push(...(ns ? namespaceBindingNames(useOf(ns[1])) : part.startsWith('*') ? ['*'] : ['default']));
    }
    return names;
  };

  const exportClauseNames = (clause: string): string[] => {
    if (clause.startsWith('*')) return ['*'];
    return clause.slice(1, -1).split(',').map((el) => el.trim())
      .filter((el) => el !== '' && !/^type\s/.test(el)).map((el) => el.split(/\s+as\s+/)[0].trim());
  };

  const requireNames = (start: number, end: number): string[] => {
    const before = window(start - 300, start);
    const after = window(end, end + 200);
    // What directly follows the call wins: `require('m').foo`, `require('m')['foo']`, `require('m')(...)`.
    const prop = /^\s*\??\.\s*([\w$]+)/.exec(after) ?? /^\s*\[\s*(['"])([^'"\r\n]+)\1\s*\]/.exec(after);
    if (prop) return [prop[2] ?? prop[1]];
    if (/^\s*\[/.test(after)) return ['*'];
    if (/^\s*\(/.test(after)) return ['default'];
    const id = new RegExp(`(?:const|let|var)\\s+(${ID})\\s*=\\s*$`).exec(before);
    if (id) return requireBindingNames(useOf(id[1]));
    const destructured = /(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*$/.exec(before);
    if (destructured) {
      return destructured[1].split(',').map((el) => el.split('=')[0].trim()).filter(Boolean)
        .map((el) => (el.startsWith('...') ? '*' : el.split(':')[0].trim().replace(/^(['"])(.*)\1$/, '$2')));
    }
    const statementStart = /[;{})]\s*$/.test(before) || (start <= 300 && before.trim() === '');
    if (statementStart && /^[ \t]*(;|\r?\n|$)/.test(after)) return [];
    return ['default'];
  };

  /**
   * With a `keyword`: matches `re` on comment-stripped text, only where the mask says that keyword is real code.
   * Without one (fail-safe pass): matches `re` on the raw text. All views share offsets, so de-duplication holds.
   */
  const scan = (re: RegExp, keyword: string | null, specGroup: number, names: (m: RegExpExecArray) => string[]): void => {
    for (const m of (keyword === null ? text : stripped).matchAll(re)) {
      const spec = m[specGroup];
      const specStart = m.index + m[0].lastIndexOf(spec);
      if (consumed.has(specStart) || (keyword !== null && !code.startsWith(keyword, m.index))) continue;
      if (spec.includes('${') || !wanted(spec)) continue;
      consumed.add(specStart);
      out.push({ offset: m.index, line: lineOf(m.index), specifier: spec, names: names(m) });
    }
  };

  scan(STATIC_IMPORT, 'import', 3, (m) => clauseNames(m[1]));
  scan(SIDE_EFFECT_IMPORT, 'import', 2, () => []);
  scan(EXPORT_FROM, 'export', 4, (m) => (m[1] ? [] : exportClauseNames(m[2])));
  scan(DYNAMIC_IMPORT, 'import', 2, () => ['*']);
  scan(REQUIRE, 'require', 2, (m) => requireNames(m.index, m.index + m[0].length));
  scan(REQUIRE_RESOLVE, 'require', 2, () => []);
  scan(IMPORT_META_RESOLVE, 'import', 2, () => []);
  // Fail-safe: whatever the precise pass skipped (possibly a mis-lexed literal) is still reported.
  for (const [re, names] of SAFETY_PATTERNS) scan(re, null, 2, () => names);
  return out.sort((a, b) => a.offset - b.offset);
}
