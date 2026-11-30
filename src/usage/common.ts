/** One import / require / re-export of a wanted specifier. `names` carry no subpath: `default`, `slug`, `*`. */
export interface RawImport {
  /** Character offset of the import, used to keep source order. */
  offset: number;
  line: number;
  specifier: string;
  names: string[];
}

/** Whether a module specifier belongs to one of the packages being scanned. */
export type Wanted = (specifier: string) => boolean;

/** How a local binding of a module value is used within its file. */
export interface BindingUse {
  /** Property names read off the binding (`x.foo`, `x['foo']`). */
  props: Set<string>;
  /** The binding itself is called: `x(...)`. */
  called: boolean;
  /** The binding is used as a whole value (passed, returned, re-exported, ...). */
  bare: boolean;
}

export function emptyUse(): BindingUse {
  return { props: new Set(), called: false, bare: false };
}

/** `const x = require('m')`: accessed properties, plus `default` when x is called, used whole, or never dereferenced. */
export function requireBindingNames(use: BindingUse): string[] {
  const names = [...use.props];
  if (names.length === 0 || use.called || use.bare) names.push('default');
  return names;
}

/** `import * as ns from 'm'`: accessed properties, plus `*` when ns is used whole or never dereferenced. */
export function namespaceBindingNames(use: BindingUse): string[] {
  const names = [...use.props];
  if (names.length === 0 || use.called || use.bare) names.push('*');
  return names;
}

/** 1-based line lookup for character offsets. */
export function lineIndex(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}
