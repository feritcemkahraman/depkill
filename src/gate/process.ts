// Runs the project's typecheck / test commands for `gate`: output captured (only the tail is kept), stdin ignored,
// and on timeout the whole process tree is killed (taskkill /T on Windows, the process group elsewhere).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

export interface ProcessResult {
  /** Exit code; null when killed by a signal or on timeout. */
  code: number | null;
  timedOut: boolean;
  /** Last 40 lines of combined stdout + stderr. */
  output: string;
}

export interface ProcessOptions {
  cwd: string;
  timeoutMs: number;
  /** Run `command` through the shell (so `npm`, `pnpm`, `yarn` resolve to their .cmd shims on Windows). */
  shell?: boolean;
  /** Extra environment variables on top of process.env. */
  env?: Record<string, string>;
}

const TAIL_LINES = 40;
/** Characters kept while running: far more than 40 lines usually take, without unbounded growth. */
const TAIL_CHARS = 64 * 1024;
/** How long to wait for stdio to close after the process exited (a background grandchild may hold the pipes). */
const DRAIN_MS = 2_000;

function lastLines(text: string): string {
  return text.replace(/\r\n/g, '\n').split('\n').slice(-TAIL_LINES).join('\n');
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    child.kill('SIGKILL');
  }
}

export function runProcess(command: string, args: string[], opts: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const child = spawn(command, args, {
      cwd: opts.cwd,
      shell: opts.shell === true,
      env: opts.env === undefined ? process.env : { ...process.env, ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group on POSIX so a timeout can kill the shell and everything it started.
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code: timedOut ? null : code, timedOut, output: lastLines(output) });
    };
    const collect = (chunk: string): void => {
      output = (output + chunk).slice(-TAIL_CHARS);
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding('utf8');
      stream?.on('data', collect);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      drain = setTimeout(() => finish(null), DRAIN_MS);
    }, opts.timeoutMs);
    child.on('error', (error) => {
      output += `\n${error.message}`;
      finish(null);
    });
    child.on('exit', (code) => {
      clearTimeout(drain);
      drain = setTimeout(() => finish(code), DRAIN_MS);
    });
    child.on('close', (code) => finish(code));
  });
}

/** `command` through the shell in `cwd`; see runProcess. */
export function runShell(command: string, cwd: string, timeoutMs: number, env?: Record<string, string>): Promise<ProcessResult> {
  return runProcess(command, [], { cwd, timeoutMs, shell: true, ...(env === undefined ? {} : { env }) });
}
