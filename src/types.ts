export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'yarn-berry';
export interface PackageJson { name?: string; version?: string; main?: string; exports?: unknown; types?: string; typings?: string; files?: unknown;
  dependencies?: Record<string,string>; devDependencies?: Record<string,string>; optionalDependencies?: Record<string,string>;
  peerDependencies?: Record<string,string>; scripts?: Record<string,string>; workspaces?: unknown; gypfile?: boolean; bin?: string | Record<string,string>; }
export interface ProjectInfo { /** Real path (fs.realpathSync) of the directory holding package.json. */ root: string; pm: PackageManager; lockfile: string | null; pkg: PackageJson; hasTsconfig: boolean; ts: TsModule | null; }
export type TsModule = typeof import('typescript');           // type-only import; devDependency
export interface GraphNode { id: string; name: string; version: string; /** Real path (fs.realpathSync) of the installed package. */ dir: string; sizeBytes: number;
  hasInstallScript: boolean; isNative: boolean; deps: string[]; }
export interface DepGraph { nodes: Map<string, GraphNode>; direct: { prod: Map<string,string>; dev: Map<string,string> }; } // name -> node id
export interface UsageSite { file: string; line: number; specifier: string; pkg: string; exportIds: string[]; }
/** export id format: `<subpath>#<name>`; root default = "#default", root named = "#padLeft", subpath default = "/get#default", namespace = "#*" */
export interface ScanEntry { name: string; kind: 'prod' | 'dev'; exclusivePackages: number; exclusiveBytes: number; installScripts: number;
  maintainers: number | null; usageSites: number; exportIds: string[]; nativeAlternative: string | null;
  status: 'candidate' | 'unused' | 'unsupported'; reason: string | null; score: number; }
export type Encoded = null | boolean | number | string | Encoded[] | { [k: string]: Encoded };
export type CaseSource = 'callsite' | 'agent' | 'generated';
export type Outcome =
  | { kind: 'return'; value: Encoded; argsAfter: Encoded[] }
  | { kind: 'throw'; name: string; message: string }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'nondeterministic' };
export interface CaseInput { id: string; exportId: string; source: CaseSource; args: Encoded[]; }
export interface Case extends CaseInput { outcome: Outcome; }
export interface CheckFailure { caseId: string; exportId: string; source: CaseSource; expected: Outcome; actual: Outcome; }
export interface CheckResult { pkg: string; total: number; passed: number; skipped: number; failures: CheckFailure[]; }
export interface GateCheck { name: string; status: 'pass' | 'fail' | 'skipped'; detail: string; }
export interface GateResult { pkg: string; pass: boolean; realCases: number; generatedCases: number; acceptedMismatches: number; checks: GateCheck[]; at: string;
  /** R36: replays ran inside Node's stable --permission sandbox. */ sandboxed: boolean;
  /** R37: sha256 (hex) of each replacement file, cases.jsonl and package.json, keyed by root-relative `/` path. */ fingerprint: Record<string, string>;
  /** R43: holdout pairs compared (fresh inputs near real usage, original vs replacement), and the seed that drew them. */ holdoutCases: number; holdoutSeed: number; }
export interface Measurement { packages: number; prodPackages: number; bytes: number; prodBytes: number; installScripts: number; maintainers: number | null; }

/** Error carrying a process exit code; `2` = usage/config error. */
export class DepkillError extends Error {
  constructor(message: string, public exitCode = 2) {
    super(message);
    this.name = 'DepkillError';
  }
}
