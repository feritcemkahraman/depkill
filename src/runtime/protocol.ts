import type { CaseInput, Outcome } from '../types.js';

/**
 * What the child process loads. `package`: the installed package `name`, resolved like a project file in
 * `resolveFrom` would resolve it (subpath export ids load `name + subpath`). `file`: one module file; the
 * subpath part of export ids is ignored and only the export name is looked up (replacements map one file
 * per subpath), strictly: `#default` is the module's `default` export and `#name` its `name` export, with none
 * of the CommonJS / `__esModule` interop fallbacks used for packages.
 */
export type ChildTarget = { kind: 'package'; name: string; resolveFrom: string } | { kind: 'file'; path: string };

/** What an export is at runtime: callable, a plain value, or its module failed to load. */
export type ExportKind = 'function' | 'value' | 'unloadable';

/** Written by the runner to a temp file whose path is the child's only argument. */
export interface ChildRequest {
  target: ChildTarget;
  /** `cases`: execute every case. `probe`: report the ExportKind of each case's export (ids are export ids). */
  mode: 'cases' | 'probe';
  cases: CaseInput[];
  caseTimeoutMs: number;
  /** Project root (the child's cwd): a replacement's fs is confined to it (R38). */
  root?: string;
}

/**
 * One protocol line from the child. `load` precedes loading a module, `run` precedes each of a case's two
 * executions (`pass` 1 and 2), so when the child hangs or dies the runner knows exactly which module or case
 * is to blame, and can time each execution separately.
 */
export type ChildMessage =
  | { t: 'load'; subpath: string }
  | { t: 'run'; id: string; pass: 1 | 2 }
  | { t: 'done'; id: string; outcome: Outcome }
  | { t: 'kind'; id: string; kind: ExportKind };

/** Prefix of every protocol line on the child's stdout; anything else on stdout is package noise. */
export const PROTOCOL_PREFIX = '\u0000DEPKILL\u0000';

/** `"/sub#name"` -> `"/sub"`; `"#name"` -> `""`. */
export function exportSubpath(exportId: string): string {
  const hash = exportId.indexOf('#');
  return hash === -1 ? '' : exportId.slice(0, hash);
}

/** `"/sub#name"` -> `"name"`; an id without `#` is treated as a root export name. */
export function exportName(exportId: string): string {
  const hash = exportId.indexOf('#');
  return hash === -1 ? exportId : exportId.slice(hash + 1);
}

/** Which module an export id lives in, for a target: file targets have a single module. */
export function moduleKey(target: ChildTarget, exportId: string): string {
  return target.kind === 'file' ? '' : exportSubpath(exportId);
}
