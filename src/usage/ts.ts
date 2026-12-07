// TypeScript-AST import collector. `typescript` is only a type import here: the module itself
// comes from ProjectInfo.ts at runtime (the project's own copy), so depkill keeps zero runtime deps.
import type * as TS from 'typescript';

import type { TsModule } from '../types.js';
import { emptyUse, namespaceBindingNames, requireBindingNames, type BindingUse, type RawImport, type Wanted } from './common.js';

export function scriptKind(ts: TsModule, file: string): TS.ScriptKind {
  const lower = file.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?ts$/.test(lower)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/** Collects every import of a wanted specifier in one file, in source order. */
export function collectWithTs(ts: TsModule, file: string, text: string, wanted: Wanted): RawImport[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
  const out: RawImport[] = [];

  /** Is this identifier occurrence a value reference (not a declaration name, property key or type)? */
  const isReference = (id: TS.Identifier): boolean => {
    const p = id.parent;
    if (ts.isShorthandPropertyAssignment(p)) return true;
    if (ts.isExportSpecifier(p)) return (p.propertyName ?? p.name) === id;
    if (ts.isQualifiedName(p) || ts.isTypeQueryNode(p) || ts.isTypeReferenceNode(p)) return false;
    const named = p as { name?: TS.Node; propertyName?: TS.Node };
    return named.name !== id && named.propertyName !== id;
  };

  /** How `binding` is used in this file. Same-file and name-based only (shadowing is not tracked). */
  const useOf = (binding: TS.Identifier): BindingUse => {
    const use = emptyUse();
    const visit = (node: TS.Node): void => {
      if (ts.isIdentifier(node) && node !== binding && node.text === binding.text && isReference(node)) {
        const p = node.parent;
        if (ts.isPropertyAccessExpression(p) && p.expression === node) {
          if (p.name.text === 'default') {
            if (ts.isPropertyAccessExpression(p.parent) && p.parent.expression === p) {
              use.props.add(p.parent.name.text);
              return;
            }
            if (ts.isVariableDeclaration(p.parent) && p.parent.initializer === p && ts.isIdentifier(p.parent.name)) {
              for (const name of requireBindingNames(useOf(p.parent.name))) use.props.add(name);
              return;
            }
          }
          use.props.add(p.name.text);
        }
        else if (ts.isElementAccessExpression(p) && p.expression === node && ts.isStringLiteralLike(p.argumentExpression)) {
          use.props.add(p.argumentExpression.text);
        } else if (ts.isCallExpression(p) && p.expression === node) use.called = true;
        else use.bare = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return use;
  };

  /** Names bound by `<pattern> = require('m')`. */
  const bindingNames = (name: TS.BindingName): string[] => {
    if (ts.isIdentifier(name)) return requireBindingNames(useOf(name));
    if (ts.isArrayBindingPattern(name)) return ['default'];
    return name.elements.map((el) => {
      const key = el.propertyName ?? el.name;
      if (el.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key))) return '*';
      return key.text;
    });
  };

  /** Names a bare `require('m')` call is used for, judged by its syntactic parent. */
  const requireNames = (call: TS.CallExpression): string[] => {
    let expr: TS.Node = call;
    while (ts.isParenthesizedExpression(expr.parent)) expr = expr.parent;
    const p = expr.parent;
    if (ts.isVariableDeclaration(p) && p.initializer === expr) return bindingNames(p.name);
    if (ts.isPropertyAccessExpression(p) && p.expression === expr) return [p.name.text];
    if (ts.isElementAccessExpression(p) && p.expression === expr) {
      return ts.isStringLiteralLike(p.argumentExpression) ? [p.argumentExpression.text] : ['*'];
    }
    if (ts.isExpressionStatement(p)) return [];
    return ['default'];
  };

  // `isTypeOnly` (deprecated in TS 5.9 in favour of phaseModifier) is kept for older project TypeScript versions.
  const importNames = (clause: TS.ImportClause | undefined): string[] => {
    if (!clause || clause.isTypeOnly) return [];
    const names: string[] = clause.name ? ['default'] : [];
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) names.push(...namespaceBindingNames(useOf(bindings.name)));
    else if (bindings) for (const el of bindings.elements) if (!el.isTypeOnly) names.push((el.propertyName ?? el.name).text);
    return names;
  };

  const exportNames = (decl: TS.ExportDeclaration): string[] => {
    if (decl.isTypeOnly) return [];
    if (!decl.exportClause || ts.isNamespaceExport(decl.exportClause)) return ['*'];
    return decl.exportClause.elements.filter((el) => !el.isTypeOnly).map((el) => (el.propertyName ?? el.name).text);
  };

  /** [specifier, names] when `node` imports a wanted specifier. */
  const inspect = (node: TS.Node): [string, () => string[]] | null => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      return [node.moduleSpecifier.text, () => importNames(node.importClause)];
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      return [node.moduleSpecifier.text, () => exportNames(node)];
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteral(node.moduleReference.expression)) {
      return [node.moduleReference.expression.text, () => (node.isTypeOnly ? [] : requireBindingNames(useOf(node.name)))];
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      const spec = node.arguments[0].text;
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return [spec, () => ['*']];
      if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1) {
        return [spec, () => requireNames(node)];
      }
      // `require.resolve('m')` / `import.meta.resolve('m')` use no export, but still need the package installed.
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve') {
        const target = callee.expression;
        const isRequire = ts.isIdentifier(target) && target.text === 'require';
        const isImportMeta = ts.isMetaProperty(target) && target.keywordToken === ts.SyntaxKind.ImportKeyword
          && target.name.text === 'meta';
        if (isRequire || isImportMeta) return [spec, () => []];
      }
    }
    return null;
  };

  const visit = (node: TS.Node): void => {
    const found = inspect(node);
    if (found && wanted(found[0])) {
      const offset = node.getStart(sf);
      out.push({ offset, line: sf.getLineAndCharacterOfPosition(offset).line + 1, specifier: found[0], names: found[1]() });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}
