// `card` measurements: a clean install of a manifest + lockfile in a fresh temp directory (never the project's own
// node_modules, which may be stale or hand-edited), measured with the same graph code as `scan`.
import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runProcess, type ProcessResult } from './gate/process.js';
import { buildGraph, dependencyClosure } from './graph.js';
import { fetchMaintainers } from './registry.js';
import { DepkillError, type DepGraph, type Measurement, type PackageJson, type PackageManager } from './types.js';
import { readJson } from './util/fs.js';

export interface InstallCommand {
  cmd: string;
  args: string[];
  /** Extra environment variables (yarn berry has no offline flag on `install`). */
  env?: Record<string, string>;
}

/** Runs `command` in `cwd`; never rejects for a failing install (the result says so). */
export type InstallRunner = (cwd: string, command: InstallCommand, timeoutMs: number) => Promise<ProcessResult>;

export interface MeasureOptions {
  /** `--offline`: the package manager's offline mode, and no registry requests for maintainers. */
  offline: boolean;
  /** Directory the package-manager config (.npmrc, .yarnrc.yml, …) is copied from. Default: the manifest directory. */
  configDir?: string;
  /** Runs the install (tests). Default: the package manager, through the shell on Windows. */
  install?: InstallRunner;
}

export interface MeasuredInstall {
  measurement: Measurement;
  /** Graph of the temp install; its node `dir`s no longer exist (the temp directory is removed). */
  graph: DepGraph;
  /** No lockfile next to the manifest: installed with fresh resolution, so the numbers may differ from the project's. */
  withoutLockfile: boolean;
}

const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const ERROR_LINES = 20;
/** Lockfile names per package manager, preferred first; every one present is copied. */
const LOCKFILES: Record<PackageManager, string[]> = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  'yarn-berry': ['yarn.lock'],
};
/**
 * Package-manager configuration an install depends on (registry and auth, yarn's pinned release and plugins,
 * pnpm settings and patches): copied when present, so the temp install resolves like the project's. No sources.
 */
const CONFIG_PATHS = ['.npmrc', '.yarnrc', '.yarnrc.yml', '.yarn/releases', '.yarn/plugins', '.yarn/patches', '.pnpmfile.cjs', 'pnpm-workspace.yaml', 'patches'];

/**
 * Clean, script-free install command. With a lockfile (default) the install is frozen: npm `ci`, pnpm
 * `--frozen-lockfile`, yarn `--frozen-lockfile`, yarn berry `--immutable`. `offline` adds the offline flag
 * (yarn berry: `YARN_ENABLE_NETWORK=0`). Yarn berry always gets `YARN_NODE_LINKER=node-modules`.
 */
export function installCommand(pm: PackageManager, opts: { offline?: boolean; lockfile?: boolean } = {}): InstallCommand {
  const frozen = opts.lockfile !== false;
  const offline = opts.offline === true ? ['--offline'] : [];
  switch (pm) {
    case 'npm':
      return { cmd: 'npm', args: [frozen ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund', ...(frozen ? [] : ['--package-lock=false']), ...offline] };
    case 'pnpm':
      return { cmd: 'pnpm', args: ['install', frozen ? '--frozen-lockfile' : '--no-frozen-lockfile', '--ignore-scripts', ...offline] };
    case 'yarn':
      return { cmd: 'yarn', args: ['install', ...(frozen ? ['--frozen-lockfile'] : []), '--ignore-scripts', ...(frozen ? [] : ['--no-lockfile']), ...offline] };
    case 'yarn-berry': {
      // node_modules even when the project uses Plug'n'Play: the measurement reads node_modules.
      const env = { YARN_NODE_LINKER: 'node-modules', ...(opts.offline === true ? { YARN_ENABLE_NETWORK: '0' } : {}) };
      return { cmd: 'yarn', args: ['install', frozen ? '--immutable' : '--no-immutable', '--mode=skip-build'], env };
    }
  }
}

/** The lockfile `pm` would use in `dir`, or null. */
export function findLockfile(dir: string, pm: PackageManager): string | null {
  const name = LOCKFILES[pm].find((candidate) => existsSync(join(dir, candidate)));
  return name === undefined ? null : join(dir, name);
}

function commandText(command: InstallCommand): string {
  const env = Object.entries(command.env ?? {}).map(([key, value]) => `${key}=${value} `).join('');
  return `${env}${[command.cmd, ...command.args].join(' ')}`;
}

/** npm, pnpm and yarn are `.cmd` shims on Windows: run them through the shell there (every token is a fixed flag). */
const defaultInstall: InstallRunner = (cwd, command, timeoutMs) => (process.platform === 'win32'
  ? runProcess([command.cmd, ...command.args].join(' '), [], { cwd, timeoutMs, shell: true, env: command.env })
  : runProcess(command.cmd, command.args, { cwd, timeoutMs, env: command.env }));

function installError(command: InstallCommand, result: ProcessResult, offline: boolean): DepkillError {
  const why = result.timedOut ? 'timed out after 10 minutes' : `failed (exit code ${result.code ?? 'none'})`;
  const hint = offline ? '\nThe offline install needs every package in the package manager cache; run depkill card without --offline.' : '';
  const tail = result.output.replace(/\r\n/g, '\n').trimEnd().split('\n').slice(-ERROR_LINES).join('\n');
  return new DepkillError(`Clean install for measuring: ${commandText(command)} ${why}.${hint}${tail === '' ? '' : `\n${tail}`}`);
}

/** Best effort: Windows may hold files briefly (antivirus, indexer), so rmSync retries on EBUSY/EPERM. */
function removeTemp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    process.stderr.write(`depkill: could not remove the temp install ${dir}: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

/** Packages, sizes and install scripts of `graph`; prod = everything reachable from a prod dependency. */
export function measurementOf(graph: DepGraph, maintainers: number | null): Measurement {
  const all = [...graph.nodes.values()];
  const prodIds = new Set([...graph.direct.prod.keys()].flatMap((name) => dependencyClosure(graph, name).map((node) => node.id)));
  const prod = all.filter((node) => prodIds.has(node.id));
  const bytes = (nodes: typeof all): number => nodes.reduce((total, node) => total + node.sizeBytes, 0);
  return {
    packages: all.length,
    prodPackages: prod.length,
    bytes: bytes(all),
    prodBytes: bytes(prod),
    installScripts: all.filter((node) => node.hasInstallScript).length,
    maintainers,
  };
}

/** buildGraph over a finished temp install; any failure names the temporary install (not the user's project). */
function readInstall(temp: string, pm: PackageManager): DepGraph {
  try {
    return buildGraph(temp, readJson<PackageJson>(join(temp, 'package.json')));
  } catch (error) {
    throw new DepkillError(`could not read the temporary install (${pm}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readManifest(dir: string): void {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) throw new DepkillError(`No package.json in ${dir} to measure.`);
  try {
    readJson<PackageJson>(file);
  } catch (error) {
    throw new DepkillError(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Installs `manifestDir/package.json` + its lockfile (+ package-manager config from `configDir`) into a fresh
 * `realpath(os.tmpdir()/depkill-*)` with `pm`'s clean install (installCommand; 10-minute timeout) and measures it:
 * every installed package (buildGraph), prod = reachable from `dependencies`, maintainers over all packages from the
 * registry (null when offline or unreachable). The temp directory is always removed. DepkillError (exit 2) on a
 * missing manifest or a failed install, with the last 20 lines of its output.
 */
export async function measureProject(manifestDir: string, pm: PackageManager, opts: MeasureOptions): Promise<MeasuredInstall> {
  readManifest(manifestDir);
  const lockfiles = LOCKFILES[pm].filter((name) => existsSync(join(manifestDir, name)));
  const command = installCommand(pm, { offline: opts.offline, lockfile: lockfiles.length > 0 });
  const configDir = opts.configDir ?? manifestDir;
  let created: string | null = null;
  try {
    created = mkdtempSync(join(tmpdir(), 'depkill-'));
    const temp = realpathSync(created);
    for (const name of ['package.json', ...lockfiles]) cpSync(join(manifestDir, name), join(temp, name));
    for (const rel of CONFIG_PATHS) {
      const from = join(configDir, ...rel.split('/'));
      if (existsSync(from)) cpSync(from, join(temp, ...rel.split('/')), { recursive: true });
    }
    const result = await (opts.install ?? defaultInstall)(temp, command, INSTALL_TIMEOUT_MS);
    if (result.timedOut || result.code !== 0) throw installError(command, result, opts.offline);
    const graph = readInstall(temp, pm);
    // fetchMaintainers would return null offline too; it is not even called then.
    const maintainers = opts.offline ? null : await fetchMaintainers([...graph.nodes.values()], { offline: false });
    return { measurement: measurementOf(graph, maintainers), graph, withoutLockfile: lockfiles.length === 0 };
  } finally {
    if (created !== null) removeTemp(created);
  }
}

/** measureProject, numbers only. */
export async function measureInstall(manifestDir: string, pm: PackageManager, opts: MeasureOptions): Promise<Measurement> {
  return (await measureProject(manifestDir, pm, opts)).measurement;
}
