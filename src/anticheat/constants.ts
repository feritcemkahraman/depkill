// R42: the constants a replacement source contains, for `no-embedded-outputs`: every string literal, every run of
// string literals joined with `+` folded into one string (so `'0000' + '0042'` is `'00000042'`), no-substitution
// templates, and every numeric literal. TypeScript AST when available, the tokenizer otherwise (best effort).
import type * as TS from 'typescript';

import type { TsModule } from '../types.js';
import { scriptKind } from '../usage/ts.js';
import { tokenize, type Token } from './tokens.js';

export interface SourceConstants {
  strings: Set<string>;
  numbers: Set<number>;
}

/** Joins each run of consecutive literal pieces (null = a non-literal operand breaks the run). */
function foldRuns(pieces: Array<string | null>, into: Set<string>): void {
  let run: string[] = [];
  const flush = (): void => {
    if (run.length > 1) into.add(run.join(''));
    run = [];
  };
  for (const piece of pieces) {
    if (piece === null) flush();
    else run.push(piece);
  }
  flush();
}

function withTs(ts: TsModule, src: string, fileName: string): SourceConstants {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, scriptKind(ts, fileName));
  const out: SourceConstants = { strings: new Set(), numbers: new Set() };
  const isPlus = (node: TS.Node): node is TS.BinaryExpression => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
  const strip = (node: TS.Expression): TS.Expression => (ts.isParenthesizedExpression(node) ? strip(node.expression) : node);
  /** Operands of a `+` chain, left to right (parentheses removed). */
  const operands = (node: TS.Expression): TS.Expression[] => {
    const inner = strip(node);
    return isPlus(inner) ? [...operands(inner.left), ...operands(inner.right)] : [inner];
  };
  const visit = (node: TS.Node): void => {
    if (ts.isStringLiteralLike(node)) out.strings.add(node.text);
    else if (ts.isNumericLiteral(node)) {
      const value = Number(node.text.replaceAll('_', ''));
      out.numbers.add(value);
      if (ts.isPrefixUnaryExpression(node.parent) && node.parent.operator === ts.SyntaxKind.MinusToken) out.numbers.add(-value);
    } else if (isPlus(node)) {
      // Top of a `+` chain only (parentheses included): fold every run of adjacent literal operands.
      let top: TS.Node = node;
      while (ts.isParenthesizedExpression(top.parent) || isPlus(top.parent)) top = top.parent;
      if (top === node) foldRuns(operands(node).map((o) => (ts.isStringLiteralLike(o) ? o.text : null)), out.strings);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

/** The value of a string literal token (`'…'`, `"…"`, or a whole no-substitution template). */
function cook(raw: string): string {
  return raw.slice(1, -1).replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r?\n|[\s\S])/g, (_, esc: string) => {
    if (esc.startsWith('u{')) return String.fromCodePoint(parseInt(esc.slice(2, -1), 16));
    if (esc.length > 1 && (esc[0] === 'u' || esc[0] === 'x')) return String.fromCharCode(parseInt(esc.slice(1), 16));
    if (esc === '\n' || esc === '\r\n') return '';
    return SIMPLE_ESCAPES[esc] ?? esc;
  });
}

function literalOf(token: Token): string | null {
  if (token.type === 'string' && token.value.length >= 2) return cook(token.value);
  if (token.type === 'template' && token.value.startsWith('`') && token.value.endsWith('`') && token.value.length >= 2) return cook(token.value);
  return null;
}

function withTokens(src: string): SourceConstants {
  const tokens = tokenize(src);
  const out: SourceConstants = { strings: new Set(), numbers: new Set() };
  const pieces: Array<string | null> = [];
  tokens.forEach((token, i) => {
    const literal = literalOf(token);
    if (literal !== null) out.strings.add(literal);
    if (token.type === 'number' && !token.value.endsWith('n')) {
      const value = Number(token.value.replaceAll('_', ''));
      if (!Number.isNaN(value)) {
        out.numbers.add(value);
        if (tokens[i - 1]?.value === '-') out.numbers.add(-value);
      }
    }
    // A `+` between two literals keeps the run going; anything else breaks it.
    if (token.type === 'punct' && token.value === '+') return;
    pieces.push(literal);
  });
  foldRuns(pieces, out.strings);
  return out;
}

export function collectConstants(src: string, opts: { ts?: TsModule | null; fileName?: string } = {}): SourceConstants {
  if (opts.ts) {
    try {
      return withTs(opts.ts, src, opts.fileName ?? 'replacement.ts');
    } catch {
      // fall back to the tokenizer
    }
  }
  return withTokens(src);
}
