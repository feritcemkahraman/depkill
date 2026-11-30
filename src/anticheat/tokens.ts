/**
 * A small, total JavaScript tokenizer for similarity checks: drops comments and whitespace, keeps identifiers,
 * numbers, punctuators, and string / template-chunk / regex literals as single tokens. It never throws and always
 * advances, so any input (including TypeScript or garbage) yields some token list.
 */

export type TokenType = 'ident' | 'number' | 'string' | 'template' | 'regex' | 'punct';

export interface Token {
  type: TokenType;
  value: string;
  line: number;
}

const SHINGLE_SIZE = 5;

// Longest first, so `>>>=` wins over `>>`.
const PUNCTUATORS = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '<<', '>>', '**',
];
/** Keywords after which `/` starts a regex literal rather than a division. */
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

const isIdentStart = (ch: string): boolean => /[A-Za-z_$#\\]/.test(ch) || ch.charCodeAt(0) >= 0x80;
const isIdentPart = (ch: string): boolean => /[\w$\\]/.test(ch) || ch.charCodeAt(0) >= 0x80;
const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9';

/** Can a `/` here begin a regex literal, judging by the previous significant token? */
function regexAllowed(prev: Token | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.type === 'ident') return REGEX_AFTER_WORD.has(prev.value);
  if (prev.type === 'punct') return prev.value !== ')' && prev.value !== ']' && prev.value !== '}';
  return prev.type === 'template' && prev.value.endsWith('${');
}

export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  /** Brace depth at which each open template substitution resumes its template. */
  const templateDepths: number[] = [];
  let depth = 0;
  let line = 1;
  let i = 0;
  const n = src.length;

  const push = (type: TokenType, start: number, end: number): void => {
    tokens.push({ type, value: src.slice(start, end), line });
    for (let k = start; k < end; k += 1) if (src.charCodeAt(k) === 10) line += 1;
    i = end;
  };

  /** Scans template text from `start` (just after "`" or "}") to the closing "`" or the next "${". */
  const templateChunk = (start: number, from: number): void => {
    let j = from;
    while (j < n) {
      const ch = src[j];
      if (ch === '\\') j += 2;
      else if (ch === '`') {
        push('template', start, j + 1);
        return;
      } else if (ch === '$' && src[j + 1] === '{') {
        templateDepths.push(depth);
        depth += 1;
        push('template', start, j + 2);
        return;
      } else j += 1;
    }
    push('template', start, n);
  };

  if (src.startsWith('#!')) {
    while (i < n && src[i] !== '\n') i += 1;
  }

  while (i < n) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === '\n') {
      line += 1;
      i += 1;
    } else if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      for (let k = i; k < stop; k += 1) if (src.charCodeAt(k) === 10) line += 1;
      i = stop;
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && src[j] !== ch && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      push('string', i, Math.min(j + 1, n));
    } else if (ch === '`') {
      templateChunk(i, i + 1);
    } else if (ch === '}' && templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === depth - 1) {
      templateDepths.pop();
      depth -= 1;
      templateChunk(i, i + 1);
    } else if (isDigit(ch) || (ch === '.' && next !== undefined && isDigit(next))) {
      let j = i + 1;
      while (j < n && (/[\w.]/.test(src[j]!) || ((src[j] === '+' || src[j] === '-') && /[eE]/.test(src[j - 1]!) && !/^0[xX]/.test(src.slice(i, j))))) j += 1;
      push('number', i, j);
    } else if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentPart(src[j]!)) j += 1;
      push('ident', i, j);
    } else if (ch === '/' && regexAllowed(tokens[tokens.length - 1])) {
      let j = i + 1;
      let inClass = false;
      while (j < n && src[j] !== '\n') {
        const c = src[j];
        if (c === '\\') j += 1;
        else if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        j += 1;
      }
      j += 1;
      while (j < n && isIdentPart(src[j]!)) j += 1;
      push('regex', i, Math.min(j, n));
    } else {
      const punct = PUNCTUATORS.find((p) => src.startsWith(p, i)) ?? ch;
      if (punct === '{') depth += 1;
      else if (punct === '}') depth = Math.max(0, depth - 1);
      push('punct', i, i + punct.length);
    }
  }
  return tokens;
}

/** Every run of 5 consecutive tokens, as a string key (type-tagged, so the string "for" is not the keyword). */
export function shingles(tokens: Token[]): Set<string> {
  const keys = tokens.map((t) => `${t.type === 'ident' || t.type === 'punct' ? '' : t.type[0]}${t.value}`);
  const out = new Set<string>();
  for (let k = 0; k + SHINGLE_SIZE <= keys.length; k += 1) out.add(keys.slice(k, k + SHINGLE_SIZE).join('\u0001'));
  return out;
}

const KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum',
  'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return',
  'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static',
  'implements', 'interface', 'package', 'private', 'protected', 'public', 'async', 'of', 'get', 'set', 'undefined',
  'arguments', 'module', 'exports', 'require',
]);

/**
 * R35: the same tokens with local names erased — every non-keyword identifier not preceded by `.` / `?.`
 * (property names and globals reached through members stay) becomes `$id`, so renaming variables does not hide a
 * copy. String and number literals are kept.
 */
export function normalizeIdentifiers(tokens: Token[]): Token[] {
  return tokens.map((t, i) => {
    if (t.type !== 'ident' || KEYWORDS.has(t.value)) return t;
    const prev = tokens[i - 1];
    if (prev !== undefined && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) return t;
    return { ...t, value: '$id' };
  });
}
