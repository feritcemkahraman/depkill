import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { moduleKey, PROTOCOL_PREFIX, type ChildMessage, type ChildRequest, type ChildTarget, type ExportKind } from './runtime/protocol.js';
import type { Case, CaseInput, Outcome } from './types.js';

export type { ChildTarget, ExportKind } from './runtime/protocol.js';

const CHILD_PATH = fileURLToPath(new URL('./runtime/child.js', import.meta.url));
const DEFAULT_CASE_TIMEOUT_MS = 2000;
const DEFAULT_LOAD_TIMEOUT_MS = 15_000;
/** Slack per execution on top of caseTimeoutMs, for encoding the result and protocol I/O. */
const EXECUTION_SLACK_MS = 750;
const STDERR_TAIL_CHARS = 4000;
/** Children run side by side on large batches, so many hanging inputs do not add up to minutes. */
const MAX_LANES = Math.max(1, Math.min(4, availableParallelism()));
const MIN_CASES_PER_LANE = 16;
/** Heap cap per child: pathological inputs (e.g. padding to length Infinity) otherwise grow to several GB. */
const CHILD_HEAP_MB = 1024;

export interface RunOptions {
  /** Per execution: a promise that has not settled by then, or synchronous code that has not returned, is a timeout. Default 2000. */
  caseTimeoutMs?: number;
  /** Budget for starting the child and for evaluating each module. Default 15000. */
  loadTimeoutMs?: number;
  /** Child working directory. Default: `resolveFrom` for packages, the file's directory for files. */
  cwd?: string;
  /** Tests only: the Node flag set used to decide on the replacement sandbox (default: this Node's). */
  nodeFlags?: NodeFlags;
}

interface Settings {
  caseTimeoutMs: number;
  loadTimeoutMs: number;
  cwd: string;
  /** Extra node flags: the R31 sandbox for replacement files, empty for original packages. */
  execArgv: string[];
  /** Node flags assumed available when building the sandbox flags (tests inject a set without --permission). */
  nodeFlags?: NodeFlags;
}

/** Compiled depkill sources (`dist/src`): child.js and the modules it imports (`../serialize.js`, …). */
const RUNTIME_ROOT = dirname(dirname(CHILD_PATH));

/** Node flags this process accepts; replaceable for tests. */
export interface NodeFlags { has(flag: string): boolean }

/**
 * R31/R32: whether replacement replays run inside Node's permission model. Only the stable `--permission` flag
 * (Node >= 22.13) counts: the older `--experimental-permission` takes a different --allow-fs-read syntax that is
 * not verified, so on those versions the sandbox is reported unavailable (code generation stays disabled).
 */
export function replacementSandboxAvailable(flags: NodeFlags = process.allowedNodeEnvironmentFlags): boolean {
  return flags.has('--permission');
}

/**
 * Flags for replaying a replacement file (never an original package): no eval / new Function, and — when the
 * sandbox is available — `--permission` with file reads limited to depkill's runtime, the request directory and
 * the replacement (plus its `.depkill/.build` directory for transpiled TypeScript), one `--allow-fs-read` per
 * path. No child processes, workers or writes.
 */
export function replacementExecArgv(file: string, requestDir: string, flags: NodeFlags = process.allowedNodeEnvironmentFlags): string[] {
  const argv = ['--disallow-code-generation-from-strings'];
  if (!replacementSandboxAvailable(flags)) return argv;
  const dir = dirname(file);
  const inBuild = basename(dir) === '.build' && basename(dirname(dir)) === '.depkill';
  const target = inBuild ? dir : file;
  // Both spellings of the replacement: the loader may open it by its real path (symlinked or 8.3 directories).
  let real = target;
  try {
    real = realpathSync.native(target);
  } catch {
    // a missing file fails to load in the child and is reported there
  }
  const reads = [...new Set([RUNTIME_ROOT, requestDir, target, real])];
  return [...argv, '--permission', ...reads.map((path) => `--allow-fs-read=${path}`)];
}

/** What one child process managed before it exited or was killed. */
interface Attempt {
  messages: ChildMessage[];
  /** The last `load` or `run` marker: what was in progress when the child stopped. */
  inProgress: Extract<ChildMessage, { t: 'load' | 'run' }> | null;
  timedOut: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/**
 * One child process over the request at `requestPath`. A watchdog kills it when a module load exceeds
 * `loadTimeoutMs` or one execution exceeds `caseTimeoutMs` plus slack (a synchronous hang never yields).
 */
function spawnChild(requestPath: string, settings: Settings): Promise<Attempt> {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [`--max-old-space-size=${CHILD_HEAP_MB}`, ...settings.execArgv, CHILD_PATH, requestPath], {
    cwd: settings.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const attempt: Attempt = { messages: [], inProgress: null, timedOut: false, code: null, signal: null, stderr: '' };
  const executionBudget = settings.caseTimeoutMs + EXECUTION_SLACK_MS;
  let timer: NodeJS.Timeout | undefined;
  const arm = (ms: number): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      attempt.timedOut = true;
      child.kill('SIGKILL'); // SIGTERM can be trapped by package code; a sync loop never yields to it anyway
    }, ms);
  };
  arm(settings.loadTimeoutMs);

  let buffered = '';
  const onLine = (line: string): void => {
    const at = line.indexOf(PROTOCOL_PREFIX);
    if (at === -1) return; // package output
    let message: ChildMessage;
    try {
      message = JSON.parse(line.slice(at + PROTOCOL_PREFIX.length)) as ChildMessage;
    } catch {
      return;
    }
    attempt.messages.push(message);
    if (message.t === 'load' || message.t === 'run') attempt.inProgress = message;
    arm(message.t === 'load' ? settings.loadTimeoutMs : executionBudget);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    lines.forEach(onLine);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    attempt.stderr = (attempt.stderr + chunk).slice(-STDERR_TAIL_CHARS);
  });

  return new Promise((resolve, reject) => {
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Cannot start depkill child process: ${error.message}`, { cause: error }));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      onLine(buffered);
      Object.assign(attempt, { code, signal });
      resolve(attempt);
    });
  });
}

function exitText(attempt: Attempt): string {
  return attempt.signal !== null ? `signal ${attempt.signal}` : `code ${attempt.code}`;
}

/** Reason recorded for the case (or module) that was in progress when the child stopped early. */
function blameReason(attempt: Attempt, phase: 'load' | 'run'): string {
  if (attempt.timedOut) {
    return phase === 'load' ? 'timeout (module load did not finish)' : 'timeout (synchronous code did not finish)';
  }
  return phase === 'load'
    ? `process exited while loading the module (${exitText(attempt)})`
    : `process exited during the call (${exitText(attempt)})`;
}

interface Drive<T> {
  target: ChildTarget;
  mode: ChildRequest['mode'];
  items: CaseInput[];
  result(message: ChildMessage): T | undefined;
  blamed(reason: string): T;
}

/**
 * Runs `items` in child processes until each has a result. When a child hangs (watchdog) or dies, the case it
 * was running — or every case of the module it was loading — gets `blamed`, and the rest run in a fresh child.
 */
async function driveLane<T>(spec: Drive<T>, settings: Settings, requestPath: string): Promise<Map<string, T>> {
  const results = new Map<string, T>();
  let pending = spec.items;
  while (pending.length > 0) {
    const request: ChildRequest = { target: spec.target, mode: spec.mode, cases: pending, caseTimeoutMs: settings.caseTimeoutMs, root: settings.cwd };
    writeFileSync(requestPath, JSON.stringify(request));
    const attempt = await spawnChild(requestPath, settings);
    const before = results.size;
    for (const message of attempt.messages) {
      const value = 'id' in message ? spec.result(message) : undefined;
      if (value !== undefined && 'id' in message) results.set(message.id, value);
    }
    const progress = attempt.inProgress;
    if (progress?.t === 'run' && !results.has(progress.id)) {
      results.set(progress.id, spec.blamed(blameReason(attempt, 'run')));
    } else if (progress?.t === 'load') {
      const reason = blameReason(attempt, 'load');
      for (const item of pending) {
        if (!results.has(item.id) && moduleKey(spec.target, item.exportId) === progress.subpath) results.set(item.id, spec.blamed(reason));
      }
    }
    pending = pending.filter((item) => !results.has(item.id));
    if (pending.length > 0 && results.size === before) {
      const tail = attempt.stderr.trim();
      throw new Error(`depkill child process stopped without running any case (${exitText(attempt)})${tail ? `:\n${tail}` : ''}`);
    }
  }
  return results;
}

/** Contiguous slices of `items`, one per lane; order inside a lane is preserved. */
function lanes<T>(items: T[]): T[][] {
  const count = Math.max(1, Math.min(MAX_LANES, Math.floor(items.length / MIN_CASES_PER_LANE)));
  const size = Math.ceil(items.length / count);
  return Array.from({ length: count }, (_, i) => items.slice(i * size, (i + 1) * size)).filter((lane) => lane.length > 0);
}

async function drive<T>(spec: Drive<T>, settings: Settings): Promise<Map<string, T>> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'depkill-run-')));
  try {
    // The request directory is only known here, so the replacement sandbox (R31) is completed here too.
    const run = spec.target.kind === 'file' ? { ...settings, execArgv: replacementExecArgv(spec.target.path, dir, settings.nodeFlags) } : settings;
    const maps = await Promise.all(lanes(spec.items).map((items, i) =>
      driveLane({ ...spec, items }, run, join(dir, `request-${i}.json`))));
    return new Map(maps.flatMap((map) => [...map]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function settingsFor(target: ChildTarget, opts: RunOptions): Settings {
  return {
    caseTimeoutMs: opts.caseTimeoutMs ?? DEFAULT_CASE_TIMEOUT_MS,
    loadTimeoutMs: opts.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS,
    cwd: opts.cwd ?? (target.kind === 'package' ? target.resolveFrom : dirname(target.path)),
    execArgv: [],
    nodeFlags: opts.nodeFlags,
  };
}

function assertUniqueIds(items: CaseInput[]): void {
  const seen = new Set<string>();
  for (const { id } of items) {
    if (seen.has(id)) throw new Error(`Duplicate case id: ${id}`);
    seen.add(id);
  }
}

/**
 * Executes each case against `target` in isolated child Node processes (env without NODE_OPTIONS) and
 * returns the cases, in order, with their recorded outcome. Each case runs twice in the same child (differing
 * results are `nondeterministic`); hangs, crashes and `process.exit` calls become `unsupported` for the case
 * responsible. Large batches are split into a few contiguous lanes that run in parallel.
 */
export async function runCases(target: ChildTarget, cases: CaseInput[], opts: RunOptions = {}): Promise<Case[]> {
  if (cases.length === 0) return [];
  assertUniqueIds(cases);
  const outcomes = await drive<Outcome>({
    target, mode: 'cases', items: cases,
    result: (message) => (message.t === 'done' ? message.outcome : undefined),
    blamed: (reason) => ({ kind: 'unsupported', reason }),
  }, settingsFor(target, opts));
  return cases.map((c) => ({ ...c, outcome: outcomes.get(c.id)! }));
}

/** Runtime kind of each export id (function / value / unloadable), loaded the same way runCases loads it. */
export async function probeExports(target: ChildTarget, exportIds: string[], opts: RunOptions = {}): Promise<Record<string, ExportKind>> {
  const unique = [...new Set(exportIds)];
  if (unique.length === 0) return {};
  const items = unique.map((exportId): CaseInput => ({ id: exportId, exportId, source: 'generated', args: [] }));
  const kinds = await drive<ExportKind>({
    target, mode: 'probe', items,
    result: (message) => (message.t === 'kind' ? message.kind : undefined),
    blamed: () => 'unloadable',
  }, settingsFor(target, opts));
  return Object.fromEntries(unique.map((id) => [id, kinds.get(id)!]));
}
