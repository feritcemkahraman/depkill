#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCard } from './card.js';
import { checkPassed, runCheck } from './check.js';
import { renderGate, runGate } from './gate.js';
import { INIT_AGENTS, runInit, type InitAgent } from './init.js';
import { detectProject } from './project.js';
import { runRecord } from './record.js';
import { renderScan, runScan } from './scan.js';
import { DepkillError } from './types.js';
import { colorEnabled, terminalWidth } from './util/term.js';
import { renderVerify, runVerify } from './verify.js';

/** Flags accepted before or after any command. */
export interface GlobalOptions {
  /** Absolute directory the project is looked up from (`--cwd`, default: process cwd). */
  cwd: string;
  json: boolean;
  offline: boolean;
}

/** A subcommand. `args` excludes the command name and global flags. Returns the exit code. */
export interface Command {
  name: string;
  /** `<name> <args…>` as shown in help. */
  usage: string;
  summary: string;
  run(args: string[], globals: GlobalOptions): Promise<number>;
}

export function writeOut(text: string): void {
  process.stdout.write(text);
}

export function writeErr(text: string): void {
  process.stderr.write(text);
}

/** Usage error (exit 2) for any argument a command does not take. */
export function expectNoArgs(command: string, args: string[]): void {
  if (args.length === 0) return;
  const [first] = args;
  throw new DepkillError(first!.startsWith('-') ? `Unknown option for ${command}: ${first}` : `${command} takes no arguments (got "${first}").`);
}

const scanCommand: Command = {
  name: 'scan',
  usage: 'scan',
  summary: 'Rank dependencies by how worthwhile and easy they are to remove',
  async run(args, globals) {
    expectNoArgs('scan', args);
    const entries = await runScan(detectProject(globals.cwd), { offline: globals.offline });
    writeOut(globals.json
      ? `${JSON.stringify(entries, null, 2)}\n`
      : renderScan(entries, { color: colorEnabled(process.stdout), width: terminalWidth() }));
    return 0;
  },
};

const DEFAULT_MAX_GENERATED = 200;
const MAX_GENERATED_LIMIT = 100_000;

function parseMaxGenerated(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value) || Number(value) > MAX_GENERATED_LIMIT) {
    throw new DepkillError(`--max-generated needs a whole number from 0 to ${MAX_GENERATED_LIMIT}.`);
  }
  return Number(value);
}

/** `record <pkg> [--max-generated N] [--from-tests] [--test-cmd "<cmd>"]`. */
function parseRecordArgs(args: string[]): { pkg: string; maxGenerated: number; fromTests: boolean; testCmd?: string } {
  const positional: string[] = [];
  let maxGenerated = DEFAULT_MAX_GENERATED;
  let fromTests = false;
  let testCmd: string | undefined;
  const setTestCmd = (value: string | undefined): void => {
    if (value === undefined || value.trim() === '' || value.startsWith('--')) {
      throw new DepkillError('--test-cmd needs a command, e.g. --test-cmd "npm run test:unit".');
    }
    testCmd = value;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--max-generated') {
      maxGenerated = parseMaxGenerated(args[i + 1]);
      i += 1;
    } else if (arg.startsWith('--max-generated=')) maxGenerated = parseMaxGenerated(arg.slice('--max-generated='.length));
    else if (arg === '--from-tests') fromTests = true;
    else if (arg === '--test-cmd') {
      setTestCmd(args[i + 1]);
      i += 1;
    } else if (arg.startsWith('--test-cmd=')) setTestCmd(arg.slice('--test-cmd='.length));
    else if (arg.startsWith('-')) throw new DepkillError(`Unknown option for record: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new DepkillError('Usage: depkill record <pkg> [--max-generated N] [--from-tests] [--test-cmd "<cmd>"]');
  if (testCmd !== undefined && !fromTests) throw new DepkillError('--test-cmd requires --from-tests.');
  return testCmd === undefined ? { pkg: positional[0]!, maxGenerated, fromTests } : { pkg: positional[0]!, maxGenerated, fromTests, testCmd };
}

const recordCommand: Command = {
  name: 'record',
  usage: 'record <pkg> [--max-generated N] [--from-tests] [--test-cmd "<cmd>"]',
  summary: 'Record how a dependency behaves on real and generated inputs',
  async run(args, globals) {
    const { pkg, maxGenerated, fromTests, testCmd } = parseRecordArgs(args);
    // With --json, stdout carries only the JSON summary; progress goes to stderr.
    const result = await runRecord(detectProject(globals.cwd), pkg, {
      maxGenerated, fromTests, ...(testCmd === undefined ? {} : { testCmd }), log: globals.json ? writeErr : writeOut,
    });
    if (globals.json) {
      const { summary, unsupported, cases } = result;
      writeOut(`${JSON.stringify({ pkg, total: cases.length, summary, unsupported }, null, 2)}\n`);
    }
    return 0;
  },
};

/** `check <pkg> [--replacement <path>]`; the path resolves from the --cwd directory. */
function parseCheckArgs(args: string[], cwd: string): { pkg: string; replacement?: string } {
  const positional: string[] = [];
  let replacement: string | undefined;
  const setReplacement = (value: string | undefined): void => {
    if (value === undefined || value === '' || value.startsWith('--')) throw new DepkillError('--replacement needs a file path.');
    replacement = resolve(cwd, value);
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--replacement') {
      setReplacement(args[i + 1]);
      i += 1;
    } else if (arg.startsWith('--replacement=')) setReplacement(arg.slice('--replacement='.length));
    else if (arg.startsWith('-')) throw new DepkillError(`Unknown option for check: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new DepkillError('Usage: depkill check <pkg> [--replacement <path>]');
  return replacement === undefined ? { pkg: positional[0]! } : { pkg: positional[0]!, replacement };
}

const checkCommand: Command = {
  name: 'check',
  usage: 'check <pkg> [--replacement <path>]',
  summary: 'Replay recorded cases against your replacement; exit 1 on any mismatch',
  async run(args, globals) {
    const { pkg, replacement } = parseCheckArgs(args, globals.cwd);
    // With --json, stdout carries only the CheckResult.
    const result = await runCheck(detectProject(globals.cwd), pkg, {
      replacement, color: colorEnabled(process.stdout), log: globals.json ? () => {} : writeOut,
    });
    if (globals.json) writeOut(`${JSON.stringify(result, null, 2)}\n`);
    return checkPassed(result) ? 0 : 1;
  },
};

/** `gate <pkg> [--test-cmd "<cmd>"] [--skip-tests]`. */
function parseGateArgs(args: string[]): { pkg: string; testCmd?: string; skipTests: boolean } {
  const positional: string[] = [];
  let testCmd: string | undefined;
  let skipTests = false;
  const setTestCmd = (value: string | undefined): void => {
    if (value === undefined || value.trim() === '' || value.startsWith('--')) throw new DepkillError('--test-cmd needs a command, e.g. --test-cmd "npm run test:unit".');
    testCmd = value;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--test-cmd') {
      setTestCmd(args[i + 1]);
      i += 1;
    } else if (arg.startsWith('--test-cmd=')) setTestCmd(arg.slice('--test-cmd='.length));
    else if (arg === '--skip-tests') skipTests = true;
    else if (arg.startsWith('-')) throw new DepkillError(`Unknown option for gate: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new DepkillError('Usage: depkill gate <pkg> [--test-cmd "<cmd>"] [--skip-tests]');
  if (testCmd !== undefined && skipTests) throw new DepkillError('--test-cmd and --skip-tests cannot be combined.');
  return testCmd === undefined ? { pkg: positional[0]!, skipTests } : { pkg: positional[0]!, testCmd, skipTests };
}

const gateCommand: Command = {
  name: 'gate',
  usage: 'gate <pkg> [--test-cmd "<cmd>"] [--skip-tests]',
  summary: 'Done rule: cases, anti-cheat, removal, typecheck and tests; exit 1 on fail',
  async run(args, globals) {
    const { pkg, testCmd, skipTests } = parseGateArgs(args);
    // Progress goes to stderr; with --json, stdout carries only the GateResult.
    const result = await runGate(detectProject(globals.cwd), pkg, { testCmd, skipTests, progress: writeErr });
    writeOut(globals.json ? `${JSON.stringify(result, null, 2)}\n` : renderGate(result, { color: colorEnabled(process.stdout) }));
    return result.pass ? 0 : 1;
  },
};

const cardCommand: Command = {
  name: 'card',
  usage: 'card',
  summary: 'Measure before/after with clean installs; write the card, badge and report',
  async run(args, globals) {
    expectNoArgs('card', args);
    // Progress and the summary go to stderr with --json; stdout then carries only the CardInput.
    const input = await runCard(detectProject(globals.cwd), { offline: globals.offline, log: globals.json ? writeErr : writeOut });
    if (globals.json) writeOut(`${JSON.stringify(input, null, 2)}\n`);
    return 0;
  },
};

/** `init [--agent claude|agents|all]` (default all). */
function parseInitArgs(args: string[]): InitAgent {
  let agent: InitAgent = 'all';
  const setAgent = (value: string | undefined): void => {
    if (value === undefined || !(INIT_AGENTS as readonly string[]).includes(value)) {
      throw new DepkillError(`--agent needs one of ${INIT_AGENTS.join(', ')}.`);
    }
    agent = value as InitAgent;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--agent') {
      setAgent(args[i + 1]);
      i += 1;
    } else if (arg.startsWith('--agent=')) setAgent(arg.slice('--agent='.length));
    else if (arg.startsWith('-')) throw new DepkillError(`Unknown option for init: ${arg}`);
    else throw new DepkillError(`init takes no arguments (got "${arg}"). Usage: depkill init [--agent claude|agents|all]`);
  }
  return agent;
}

const initCommand: Command = {
  name: 'init',
  usage: 'init [--agent claude|agents|all]',
  summary: 'Install the agent instructions (Claude Code skill, AGENTS.md section)',
  async run(args, globals) {
    const agent = parseInitArgs(args);
    const project = detectProject(globals.cwd);
    const written = runInit(project, { agent });
    if (globals.json) writeOut(`${JSON.stringify({ written }, null, 2)}\n`);
    else {
      writeOut([
        ...written.map((file) => `Wrote ${relative(project.root, file).split(sep).join('/')}`),
        'Next: ask your coding agent to "use depkill to remove my smallest dependencies".',
        '',
      ].join('\n'));
    }
    return 0;
  },
};

const verifyCommand: Command = {
  name: 'verify',
  usage: 'verify [pkg]',
  summary: 'Re-verify gated removals against pinned cases (for CI); exit 1 on fail',
  async run(args, globals) {
    const unknown = args.find((a) => a.startsWith('-'));
    if (unknown !== undefined) throw new DepkillError(`Unknown option for verify: ${unknown}`);
    if (args.length > 1) throw new DepkillError('Usage: depkill verify [pkg]');
    const result = await runVerify(detectProject(globals.cwd), args[0] === undefined ? {} : { pkg: args[0] });
    writeOut(globals.json ? `${JSON.stringify(result, null, 2)}\n` : renderVerify(result, { color: colorEnabled(process.stdout) }));
    return result.pass ? 0 : 1;
  },
};

/** Registered subcommands; later commands append here. */
export const commands: Command[] = [initCommand, scanCommand, recordCommand, checkCommand, gateCommand, verifyCommand, cardCommand];

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

function helpText(): string {
  const width = Math.max(...commands.map((c) => c.usage.length));
  return [
    'Usage: depkill <command> [options]',
    '',
    'Prove an npm dependency can be deleted: record its behavior, replay it against a replacement, gate the removal.',
    '',
    'Commands:',
    ...commands.map((c) => `  ${c.usage.padEnd(width)}  ${c.summary}`),
    '',
    'Global options:',
    '  --cwd <dir>  Project directory (default: current directory)',
    '  --json       Machine-readable output on stdout',
    '  --offline    Never contact the npm registry',
    '  --help       Show this help',
    '  --version    Show the depkill version',
    '',
  ].join('\n');
}

interface Parsed {
  globals: GlobalOptions;
  help: boolean;
  version: boolean;
  rest: string[];
}

/** Pulls global flags out of `argv` wherever they appear; everything after `--` is passed through untouched. */
function parseArgv(argv: string[]): Parsed {
  const parsed: Parsed = { globals: { cwd: process.cwd(), json: false, offline: false }, help: false, version: false, rest: [] };
  const setCwd = (value: string | undefined): void => {
    if (value === undefined || value === '' || value.startsWith('--')) throw new DepkillError('--cwd needs a directory.');
    parsed.globals.cwd = resolve(value);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      parsed.rest.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--cwd') {
      setCwd(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--cwd=')) setCwd(arg.slice('--cwd='.length));
    else if (arg === '--json') parsed.globals.json = true;
    else if (arg === '--offline') parsed.globals.offline = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--version' || arg === '-v') parsed.version = true;
    else parsed.rest.push(arg);
  }
  return parsed;
}

/** Runs the CLI and returns the exit code (0 ok, 1 check/gate failed, 2 usage/config error). Never exits the process. */
export async function main(argv: string[]): Promise<number> {
  try {
    const { globals, help, version: showVersion, rest } = parseArgv(argv);
    if (help) {
      writeOut(helpText());
      return 0;
    }
    if (showVersion) {
      writeOut(`${version()}\n`);
      return 0;
    }
    const [name, ...args] = rest;
    if (name === undefined) {
      writeErr(helpText());
      return 2;
    }
    const command = commands.find((c) => c.name === name);
    if (command === undefined) {
      writeErr(`Unknown command: ${name}\n\n${helpText()}`);
      return 2;
    }
    return await command.run(args, globals);
  } catch (error) {
    if (error instanceof DepkillError) {
      writeErr(`depkill: ${error.message}\n`);
      return error.exitCode;
    }
    writeErr(`depkill: unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    return 2;
  }
}

/** True when this module is the process entry point (also through npm's bin shims and symlinks). */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  void main(process.argv.slice(2)).then((code) => {
    // Exit once stdout has flushed: pipes are asynchronous on Windows and macOS.
    process.stdout.write('', () => process.exit(code));
  });
}
