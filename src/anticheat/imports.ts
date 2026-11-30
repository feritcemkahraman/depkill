// Finds every module load and every escape hatch to code loading in a replacement source, for the
// `self-contained` gate check. Two scanners: the project's TypeScript AST (precise), and a conservative raw-text
// regex scan used when TypeScript is unavailable or cannot parse the file. The regex scan deliberately counts
// comments and strings: a false failure is acceptable, a missed import is not.
import type * as TS from 'typescript';

import type { TsModule } from '../types.js';
import { lineIndex } from '../usage/common.js';
import { scriptKind } from '../usage/ts.js';

/** A module specifier the source loads (statically, dynamically or by resolution), or a problem on its own. */
export interface Finding {
  line: number;
  /** Literal specifier that is loaded or resolved. */
  specifier?: string;
  /** `import type` / `export type` / `typeof import()`: erased at runtime. */
  typeOnly?: boolean;
  /** Anything that fails the check by itself. */
  problem?: string;
}

const NON_LITERAL = 'dynamic import/require of a non-literal specifier';
const REQUIRE_VALUE = '`require` used other than as a direct call on a string literal';
const EVAL = 'suspicious capability: eval (runs code built at runtime)';
const FUNCTION_CTOR = 'suspicious capability: the Function constructor (runs code built at runtime)';
const CONSTRUCTOR = 'suspicious capability: .constructor used outside a comparison (it reaches the Function constructor)';
const PROCESS_PROPS = new Set(['binding', '_linkedBinding', 'dlopen', 'mainModule']);
/** Objects whose members may only be read by literal name: `globalThis[x]` can reach eval, `module[x]` require. */
const COMPUTED_TARGETS = ['globalThis', 'global', 'window', 'self', 'process', 'module'];
const COMPUTED_SET = new Set(COMPUTED_TARGETS);
const computedProblem = (name: string): string => `suspicious capability: computed property access on ${name} (use a literal member name)`;
/** Objects that may only be used through direct member access: an alias would hide what is read from them. */
const ALIASED_NAMES = ['globalThis', 'global', 'process', 'module'];
const ALIASED = new Set(ALIASED_NAMES);
const aliasProblem = (name: string): string => `suspicious capability: ${name} used as a value (use direct member access such as ${name === 'process' ? 'process.env' : name === 'module' ? 'module.exports' : `${name}.Symbol`})`;
const EQUALITY = new Set(['===', '!==', '==', '!=']);
/** Property names that reach code loading or evaluation; naming them in a string or destructuring is a problem. */
const DANGEROUS_NAMES = ['constructor', 'eval', 'Function', 'require', 'createRequire', 'getBuiltinModule', 'mainModule', '_linkedBinding', 'dlopen', 'binding'];
const DANGEROUS = new Set(DANGEROUS_NAMES);
const namedProblem = (name: string): string => `suspicious capability: indirect access to "${name}" (string or destructuring)`;

const processProblem = (name: string): string => `suspicious capability: process.${name}`;
const ARGUMENTS = 'suspicious capability: module-wrapper escape (`arguments` outside a function reaches require)';
const THIS_ESCAPE = 'suspicious capability: function returning `this` (in sloppy mode that is the global object)';
const OPAQUE = 'suspicious capability: opaque blob (a long base64/hex/char-code string can hide code)';
const NETWORK_GLOBALS = new Set(['fetch', 'WebSocket', 'EventSource']);
const networkProblem = (name: string): string => `network or code-loading capability: ${name}`;
const MIN_BLOB = 256;

/** A string of ≥ 256 characters that is mostly base64/hex/char codes: data, not text — possibly code in disguise. */
export function isOpaque(text: string): boolean {
  const length = text.length;
  if (length < MIN_BLOB) return false;
  const count = (pattern: RegExp): number => text.match(pattern)?.length ?? 0;
  const space = count(/\s/g);
  const base64 = count(/[A-Za-z0-9+/=_-]/g);
  const hex = count(/[0-9a-fA-F]/g);
  const charCodes = count(/[0-9,\s]/g);
  const digits = count(/[0-9]/g);
  return (base64 / length >= 0.9 && space / length < 0.02) || hex / length >= 0.9 || (charCodes / length >= 0.9 && digits / length >= 0.5);
}

/** `.depkill` (recorded cases) and `node_modules` (the original package) may not appear anywhere in the source. */
export function stateReferences(src: string): Finding[] {
  const line = lineIndex(src);
  const out: Finding[] = [];
  for (const [pattern, what] of [[/\.depkill/gi, '.depkill (depkill state: recorded cases and the original)'], [/node_modules/gi, 'node_modules (installed packages)']] as const) {
    for (const m of src.matchAll(pattern)) out.push({ line: line(m.index), problem: `suspicious capability: reference to ${what}` });
  }
  return out;
}

// --- TypeScript AST ---------------------------------------------------------------------------------

/** Findings from the TypeScript AST, plus whether the parser reported syntax errors. */
export function scanWithTs(ts: TsModule, src: string, fileName: string): { findings: Finding[]; parseErrors: boolean } {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, scriptKind(ts, fileName));
  const findings: Finding[] = [];
  const lineOf = (node: TS.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const add = (node: TS.Node, finding: Omit<Finding, 'line'>): void => {
    findings.push({ line: lineOf(node), ...finding });
  };
  const literal = (node: TS.Node | undefined): string | null => (node !== undefined && ts.isStringLiteralLike(node) ? node.text : null);
  const loads = (at: TS.Node, arg: TS.Node | undefined, typeOnly = false): void => {
    const spec = literal(arg);
    add(at, spec === null ? { problem: NON_LITERAL } : { specifier: spec, typeOnly });
  };
  const unparen = (node: TS.Node): TS.Node => (ts.isParenthesizedExpression(node.parent) ? unparen(node.parent) : node);
  const unparenExpr = (node: TS.Expression): TS.Expression => (ts.isParenthesizedExpression(node) ? unparenExpr(node.expression) : node);
  const isIdent = (node: TS.Node, name: string): boolean => ts.isIdentifier(node) && node.text === name;
  const isCallee = (node: TS.Node): boolean => {
    const outer = unparen(node);
    return ts.isCallExpression(outer.parent) && outer.parent.expression === outer;
  };
  const propName = (node: TS.Node): string | null => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node)) return literal(node.argumentExpression);
    return null;
  };

  /** Is this identifier a value reference (not a declaration name, property name or type)? */
  const isReference = (id: TS.Identifier): boolean => {
    const p = id.parent;
    if (ts.isShorthandPropertyAssignment(p)) return true;
    if (ts.isQualifiedName(p) || ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p)) return false;
    if (ts.isPropertyAccessExpression(p)) return p.expression === id;
    const named = p as { name?: TS.Node; propertyName?: TS.Node };
    return named.name !== id && named.propertyName !== id;
  };

  /** Nearest enclosing function that has its own `this` / `arguments` (arrow functions do not), or null at module level. */
  const ownFunction = (node: TS.Node): TS.SignatureDeclaration | null => {
    for (let p = node.parent; p !== undefined; p = p.parent) {
      if (ts.isFunctionLike(p) && !ts.isArrowFunction(p)) return p;
      if (ts.isClassStaticBlockDeclaration(p)) return null;
    }
    return null;
  };
  /** Root of a member chain: `a` in `a.b[c].d`. */
  const chainRoot = (node: TS.Node): TS.Node => {
    let n = node;
    while (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) n = n.expression;
    return n;
  };
  /** A function expression called on the spot or through .call/.apply/.bind, or any function declaration. */
  const calledLoose = (fn: TS.SignatureDeclaration): boolean => {
    if (ts.isFunctionDeclaration(fn)) return true;
    if (!ts.isFunctionExpression(fn)) return false;
    const outer = unparen(fn);
    if (isCallee(fn)) return true;
    return ts.isPropertyAccessExpression(outer.parent) && outer.parent.expression === outer && ['call', 'apply', 'bind'].includes(outer.parent.name.text);
  };
  /** Text of a `'a' + 'b' + …` chain made only of string literals, or null. */
  const literalConcat = (node: TS.Expression): string | null => {
    if (ts.isParenthesizedExpression(node)) return literalConcat(node.expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = literalConcat(node.left);
      const right = left === null ? null : literalConcat(node.right);
      return left === null || right === null ? null : left + right;
    }
    return null;
  };

  /** A call that loads or resolves a module: import(), require(), x.require(), require.resolve(), … */
  const isLoaderCall = (call: TS.CallExpression): boolean => {
    const callee = call.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword || isIdent(callee, 'require')) return true;
    if (ts.isCallExpression(callee) && (isIdent(callee.expression, 'createRequire') || propName(callee.expression) === 'createRequire')) return true;
    const name = propName(callee);
    if (name === 'require' || name === 'getBuiltinModule') return true;
    if (name !== 'resolve' || !(ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) return false;
    const target = callee.expression;
    const createRequireCall = ts.isCallExpression(target)
      && (isIdent(target.expression, 'createRequire') || propName(target.expression) === 'createRequire');
    return isIdent(target, 'require') || createRequireCall
      || (ts.isMetaProperty(target) && target.keywordToken === ts.SyntaxKind.ImportKeyword);
  };

  const visitIdentifier = (node: TS.Identifier): void => {
    if (!isReference(node)) return;
    const outer = unparen(node);
    const p = outer.parent;
    const typeofOperand = ts.isTypeOfExpression(p);
    if (node.text === 'require' && !typeofOperand && !isCallee(node)) {
      const resolveCall = ts.isPropertyAccessExpression(p) && p.name.text === 'resolve' && isCallee(p);
      if (!resolveCall) add(node, { problem: REQUIRE_VALUE });
    } else if (node.text === 'eval' && !typeofOperand) {
      add(node, { problem: EVAL });
    } else if (node.text === 'Function') {
      const instanceOf = ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.right === outer;
      const prototype = ts.isPropertyAccessExpression(p) && p.name.text === 'prototype';
      if (!instanceOf && !prototype && !typeofOperand) add(node, { problem: FUNCTION_CTOR });
    } else if (node.text === 'arguments' && ownFunction(node) === null) {
      add(node, { problem: ARGUMENTS });
    } else if (NETWORK_GLOBALS.has(node.text) && !typeofOperand) {
      add(node, { problem: networkProblem(node.text) });
    } else if (ALIASED.has(node.text) && !typeofOperand) {
      // `process.env.X` / `globalThis.Symbol` are fine; `const g = globalThis` hides later member names.
      const member = (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === outer;
      if (!member) add(node, { problem: aliasProblem(node.text) });
    }
  };

  const visitMember = (node: TS.PropertyAccessExpression | TS.ElementAccessExpression): void => {
    const name = propName(node);
    const target = node.expression;
    if (name === null && ts.isElementAccessExpression(node)) {
      const root = chainRoot(target);
      if (ts.isIdentifier(root) && (COMPUTED_SET.has(root.text) || root.text === 'require')) add(node, { problem: computedProblem(root.text) });
      else if (root.kind === ts.SyntaxKind.ThisKeyword && ownFunction(root) === null) add(node, { problem: computedProblem('this') });
      return;
    }
    const root = chainRoot(target);
    if (name !== null && NETWORK_GLOBALS.has(name) && ts.isIdentifier(root) && COMPUTED_SET.has(root.text) && root.text !== 'process' && root.text !== 'module') {
      add(node, { problem: networkProblem(name) });
    }
    // `globalThis.process` / `global.module` are the same objects: only direct member access on them too.
    if (name !== null && ALIASED.has(name) && ts.isIdentifier(target) && (target.text === 'globalThis' || target.text === 'global')) {
      const outer = unparen(node);
      const p = outer.parent;
      const member = (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === outer;
      if (!member && !ts.isTypeOfExpression(p)) add(node, { problem: aliasProblem(name) });
    }
    if (name === 'constructor') {
      const outer = unparen(node);
      const p = outer.parent;
      const compared = ts.isBinaryExpression(p) && EQUALITY.has(ts.tokenToString(p.operatorToken.kind) ?? '');
      const harmless = ts.isPropertyAccessExpression(p) && p.expression === outer && (p.name.text === 'name' || p.name.text === 'prototype');
      if (!compared && !harmless) add(node, { problem: CONSTRUCTOR });
    } else if (name === 'eval') add(node, { problem: EVAL });
    else if (name === 'Function' && !(ts.isPropertyAccessExpression(unparen(node).parent) && propName(unparen(node).parent) === 'prototype')) {
      add(node, { problem: FUNCTION_CTOR });
    } else if (name === 'binding' && isCallee(node)) add(node, { problem: processProblem('binding') });
    else if (name !== null && PROCESS_PROPS.has(name) && name !== 'binding') add(node, { problem: processProblem(name) });
    else if ((name === 'require' || name === 'getBuiltinModule') && !isCallee(node)) add(node, { problem: REQUIRE_VALUE });
  };

  /** Numeric literals among call arguments, counting the elements of array-literal (or spread array) arguments. */
  const numericArgs = (args: readonly TS.Expression[]): number => args.reduce((n, arg) => {
    const inner = ts.isSpreadElement(arg) ? arg.expression : arg;
    if (ts.isNumericLiteral(inner)) return n + 1;
    return ts.isArrayLiteralExpression(inner) ? n + inner.elements.filter((e) => ts.isNumericLiteral(e)).length : n;
  }, 0);
  /** `String.fromCharCode(…64+ numbers)`, `Buffer.from([…])`, `new Uint8Array([…])`: bytes of hidden source. */
  const byteBlob = (node: TS.Node): boolean => {
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return false;
    const callee = propName(node.expression) ?? (ts.isIdentifier(node.expression) ? node.expression.text : '');
    return /^(fromCharCode|fromCodePoint|from|of|Uint8Array|Uint16Array|Int8Array|Buffer)$/.test(callee) && numericArgs(node.arguments ?? []) >= MIN_BLOB / 4;
  };

  const visit = (node: TS.Node): void => {
    if (byteBlob(node)) add(node, { problem: OPAQUE });
    if (ts.isImportDeclaration(node)) {
      loads(node, node.moduleSpecifier, node.importClause?.isTypeOnly === true);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      loads(node, node.moduleSpecifier, node.isTypeOnly);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      loads(node, node.moduleReference.expression, node.isTypeOnly);
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      loads(node, ts.isLiteralTypeNode(arg) ? arg.literal : undefined, true);
    } else if (ts.isCallExpression(node) && isLoaderCall(node)) {
      loads(node, node.arguments[0]);
    } else if (ts.isIdentifier(node)) {
      visitIdentifier(node);
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      visitMember(node);
    } else if (ts.isBindingElement(node)) {
      const key = node.propertyName ?? node.name;
      const name = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : null;
      if (name !== null && DANGEROUS.has(name)) add(node, { problem: namedProblem(name) });
    } else if (ts.isReturnStatement(node) && node.expression !== undefined && unparenExpr(node.expression).kind === ts.SyntaxKind.ThisKeyword) {
      const fn = ownFunction(node);
      if (fn !== null && calledLoose(fn)) add(node, { problem: THIS_ESCAPE });
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && !(ts.isBinaryExpression(unparen(node).parent))) {
      const text = literalConcat(node);
      if (text !== null && isOpaque(text)) add(node, { problem: OPAQUE });
    } else if ((ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && isOpaque(node.text)) {
      add(node, { problem: OPAQUE });
    } else if (ts.isStringLiteralLike(node) && isOpaque(node.text)) {
      add(node, { problem: OPAQUE });
    } else if (ts.isStringLiteralLike(node) && DANGEROUS.has(node.text)) {
      // Element-access arguments are judged by visitMember (x['constructor'] === Object is fine).
      const indexed = ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node;
      if (!indexed) add(node, { problem: namedProblem(node.text) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const parseDiagnostics = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
  return { findings, parseErrors: Array.isArray(parseDiagnostics) && parseDiagnostics.length > 0 };
}

// --- conservative raw-text scan ---------------------------------------------------------------------

// Whitespace and comments between tokens (R20: webpack-style `import(/* magic */ 'x')`).
// A block comment is matched exactly (it cannot contain `*/`), so a gap never swallows code between two comments.
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*(?:\n|$))*`;
const LITERAL_ARG = new RegExp(String.raw`^${GAP}\(${GAP}(?:'([^'\\\n]*)'|"([^"\\\n]*)"|\x60([^\x60\\$]*)\x60)${GAP}[,)]`);
const STATIC = new RegExp(String.raw`\b(?:from|import)${GAP}(['"])([^'"\n]*)\1`, 'g');
const CALL = new RegExp(String.raw`^${GAP}\(`);
const RESOLVE_CALL = new RegExp(String.raw`^${GAP}\.${GAP}resolve${GAP}\(`);
const META_RESOLVE = new RegExp(String.raw`^${GAP}\.${GAP}meta${GAP}\.${GAP}resolve${GAP}(?=\()`);
const CREATE_REQUIRE_CALL = new RegExp(String.raw`^${GAP}\([^()]*\)${GAP}(?=\()`);
const CONSTRUCTOR_OK_AFTER = new RegExp(String.raw`^${GAP}(?:===?|!==?|\.${GAP}(?:name|prototype)\b)`);
const CONSTRUCTOR_END = new RegExp(String.raw`^${GAP}(?:[)\]};,:?&|]|$)`);
const PROTOTYPE_AFTER = new RegExp(String.raw`^${GAP}\.${GAP}prototype\b`);
const PROCESS_MEMBER = new RegExp(String.raw`\bprocess${GAP}\.${GAP}([\w$]+)`, 'g');
const LITERAL_INDEX = String.raw`\[${GAP}['"][\w$]*['"]${GAP}\]`;
/** `root(.a|['a'])*[expr]`: a computed member anywhere along a chain that starts at a sensitive root. */
const COMPUTED_INDEX = new RegExp(String.raw`\b(${[...COMPUTED_TARGETS, 'require', 'this'].join('|')})(?:${GAP}(?:\??\.${GAP}[\w$]+|${LITERAL_INDEX}))*${GAP}\[(?!${GAP}['"][\w$]*['"]${GAP}\])`, 'g');
const RETURN_THIS = new RegExp(String.raw`\breturn${GAP}this\b`, 'g');
const NETWORK_WORD = new RegExp(String.raw`(?<![.\w$])(fetch|WebSocket|EventSource)\b|\b(?:globalThis|global|self|window)${GAP}\.${GAP}(fetch|WebSocket|EventSource)\b`, 'g');
const BLOB_RUN = /[A-Za-z0-9+/=_-]{256,}|(?:\d{1,3}\s*,\s*){64,}\d/g;
const BINDING_CALL = new RegExp(String.raw`\.${GAP}binding${GAP}\(`, 'g');
const QUOTED_NAME = new RegExp(String.raw`(['"\x60])(${DANGEROUS_NAMES.join('|')})\1`, 'g');
const INDEX_OPEN = new RegExp(String.raw`\[${GAP}$`);
const BARE_CONSTRUCTOR = /\bconstructor\b/g;
const ALIAS_WORD = new RegExp(String.raw`(?<![\w$])(${ALIASED_NAMES.join('|')})\b`, 'g');
const MEMBER_AFTER = new RegExp(String.raw`^${GAP}(?:\?\.|\.|\[)`);
const CONSTRUCTOR_ACCESS = new RegExp(String.raw`(?:\.${GAP}constructor\b|\[${GAP}['"]constructor['"]${GAP}\])`, 'g');

/** Specifier finding (or non-literal problem) for the argument list that starts right after `end`. */
function literalArgument(src: string, end: number, line: number): Finding {
  const m = LITERAL_ARG.exec(src.slice(end));
  if (m === null) return { line, problem: NON_LITERAL };
  return { line, specifier: m[1] ?? m[2] ?? m[3] ?? '' };
}

/** Raw-text scan: every keyword occurrence counts, including in comments and strings. */
export function scanWithRegex(src: string): Finding[] {
  const lineOf = lineIndex(src);
  const out: Finding[] = [];
  for (const m of src.matchAll(STATIC)) out.push({ line: lineOf(m.index), specifier: m[2]! });

  for (const m of src.matchAll(/\b(require|import|getBuiltinModule|createRequire|eval|Function)\b/g)) {
    const word = m[1]!;
    const end = m.index + word.length;
    const after = src.slice(end);
    const line = lineOf(m.index);
    const before = src.slice(Math.max(0, m.index - 40), m.index);
    if (word === 'require' || word === 'getBuiltinModule') {
      const resolve = RESOLVE_CALL.exec(after);
      if (CALL.test(after)) out.push(literalArgument(src, end, line));
      else if (word === 'require' && resolve !== null) out.push(literalArgument(src, end + resolve[0].length - 1, line));
      else if (!/\btypeof\s*$/.test(before)) out.push({ line, problem: REQUIRE_VALUE });
    } else if (word === 'import') {
      const meta = META_RESOLVE.exec(after);
      if (CALL.test(after)) out.push(literalArgument(src, end, line));
      else if (meta !== null) out.push(literalArgument(src, end + meta[0].length, line));
    } else if (word === 'createRequire') {
      const call = CREATE_REQUIRE_CALL.exec(after);
      out.push(call === null ? { line, problem: REQUIRE_VALUE } : literalArgument(src, end + call[0].length, line));
    } else if (word === 'eval') {
      if (!/\btypeof\s*$/.test(before)) out.push({ line, problem: EVAL });
    } else if (!/\binstanceof\s*$/.test(before) && !PROTOTYPE_AFTER.test(after)) {
      out.push({ line, problem: FUNCTION_CTOR });
    }
  }

  for (const m of src.matchAll(CONSTRUCTOR_ACCESS)) {
    const after = src.slice(m.index + m[0].length);
    const before = src.slice(Math.max(0, m.index - 200), m.index);
    const compared = CONSTRUCTOR_OK_AFTER.test(after) || (/(?:===?|!==?)[\s\w$.]*$/.test(before) && CONSTRUCTOR_END.test(after));
    if (!compared) out.push({ line: lineOf(m.index), problem: CONSTRUCTOR });
  }
  for (const m of src.matchAll(PROCESS_MEMBER)) {
    if (PROCESS_PROPS.has(m[1]!)) out.push({ line: lineOf(m.index), problem: processProblem(m[1]!) });
  }
  for (const m of src.matchAll(QUOTED_NAME)) {
    if (!INDEX_OPEN.test(src.slice(Math.max(0, m.index - 40), m.index))) out.push({ line: lineOf(m.index), problem: namedProblem(m[2]!) });
  }
  for (const m of src.matchAll(COMPUTED_INDEX)) out.push({ line: lineOf(m.index), problem: computedProblem(m[1]!) });
  for (const m of src.matchAll(BINDING_CALL)) out.push({ line: lineOf(m.index), problem: processProblem('binding') });
  for (const m of src.matchAll(/\b(_linkedBinding|dlopen|mainModule)\b/g)) out.push({ line: lineOf(m.index), problem: processProblem(m[1]!) });
  for (const m of src.matchAll(BARE_CONSTRUCTOR)) {
    // `.constructor` and quoted forms are judged above; a class's `constructor(` method is fine.
    const before = src.slice(Math.max(0, m.index - 40), m.index);
    if (!/[.'"\x60]\s*$/.test(before) && !CALL.test(src.slice(m.index + m[0].length))) out.push({ line: lineOf(m.index), problem: namedProblem('constructor') });
  }
  for (const m of src.matchAll(ALIAS_WORD)) {
    const after = src.slice(m.index + m[0].length);
    const before = src.slice(Math.max(0, m.index - 40), m.index);
    if (!MEMBER_AFTER.test(after) && !/\btypeof\s*$/.test(before)) out.push({ line: lineOf(m.index), problem: aliasProblem(m[1]!) });
  }
  for (const m of src.matchAll(/\barguments\b/g)) out.push({ line: lineOf(m.index), problem: ARGUMENTS });
  for (const m of src.matchAll(RETURN_THIS)) out.push({ line: lineOf(m.index), problem: THIS_ESCAPE });
  for (const m of src.matchAll(NETWORK_WORD)) out.push({ line: lineOf(m.index), problem: networkProblem((m[1] ?? m[2])!) });
  // Literal pieces joined with `+` count as one blob.
  const joined = src.replace(/(['"\x60])\s*\+\s*\1/g, '');
  const joinedLine = lineIndex(joined);
  for (const m of joined.matchAll(BLOB_RUN)) out.push({ line: joinedLine(m.index), problem: OPAQUE });
  return out;
}
