import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { AGENTS_END, AGENTS_START, runInit } from '../src/init.js';
import { detectProject } from '../src/project.js';
import { DepkillError, type ProjectInfo } from '../src/types.js';

const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const skillSource = lf(readFileSync(fileURLToPath(new URL('../../skills/depkill/SKILL.md', import.meta.url)), 'utf8'));
const sectionSource = lf(readFileSync(fileURLToPath(new URL('../../skills/AGENTS.section.md', import.meta.url)), 'utf8'));
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempProject(): ProjectInfo {
  const dir = mkdtempSync(join(tmpdir(), 'depkill-init-'));
  temps.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }));
  mkdirSync(join(dir, 'node_modules'));
  return detectProject(dir);
}

const count = (text: string, needle: string): number => text.split(needle).length - 1;
const skillPath = (p: ProjectInfo): string => join(p.root, '.claude', 'skills', 'depkill', 'SKILL.md');
const agentsPath = (p: ProjectInfo): string => join(p.root, 'AGENTS.md');

test('bundled agent instructions exist and use the real command names', () => {
  assert.match(skillSource, /^---\nname: depkill\ndescription: Remove an npm dependency by rewriting it locally/);
  for (const text of [skillSource, sectionSource]) {
    for (const cmd of ['depkill scan', 'depkill record', 'depkill check', 'depkill gate', 'depkill card']) assert.ok(text.includes(cmd), cmd);
    for (const file of ['inputs.mjs', 'accepted.json', 'config.json']) assert.ok(text.includes(file), file);
  }
});

test('init --agent all writes the Claude skill and an AGENTS.md section', () => {
  const project = tempProject();
  const written = runInit(project, { agent: 'all' });
  assert.deepEqual(written, [skillPath(project), agentsPath(project)]);
  assert.equal(readFileSync(skillPath(project), 'utf8'), skillSource);
  const agents = readFileSync(agentsPath(project), 'utf8');
  assert.equal(count(agents, AGENTS_START), 1);
  assert.equal(count(agents, AGENTS_END), 1);
  assert.ok(agents.includes(sectionSource.trim()));
});

test('running init twice leaves exactly one depkill block', () => {
  const project = tempProject();
  runInit(project, { agent: 'all' });
  const first = readFileSync(agentsPath(project), 'utf8');
  runInit(project, { agent: 'all' });
  const second = readFileSync(agentsPath(project), 'utf8');
  assert.equal(count(second, AGENTS_START), 1);
  assert.equal(second, first);
});

test('existing AGENTS.md content around the block is preserved and a stale block replaced', () => {
  const project = tempProject();
  const before = '# Agents\n\nAlways run the linter.\n';
  const after = '\n## Other rules\n\nKeep commits small.\n';
  writeFileSync(agentsPath(project), `${before}\n${AGENTS_START}\nold depkill rules\n${AGENTS_END}\n${after}`);
  runInit(project, { agent: 'agents' });
  const agents = readFileSync(agentsPath(project), 'utf8');
  assert.ok(agents.startsWith(before), agents);
  assert.ok(agents.endsWith(after), agents);
  assert.ok(!agents.includes('old depkill rules'));
  assert.equal(count(agents, AGENTS_START), 1);
  assert.ok(agents.includes(sectionSource.trim()));
});

test('an AGENTS.md without a block gets the block appended after its content', () => {
  const project = tempProject();
  writeFileSync(agentsPath(project), '# Agents\n\nAlways run the linter.');
  runInit(project, { agent: 'agents' });
  const agents = readFileSync(agentsPath(project), 'utf8');
  assert.ok(agents.startsWith('# Agents\n\nAlways run the linter.\n\n<!-- depkill:start -->\n'), agents);
  assert.ok(agents.endsWith(`${AGENTS_END}\n`));
});

test('CRLF AGENTS.md files keep CRLF line endings', () => {
  const project = tempProject();
  writeFileSync(agentsPath(project), '# Agents\r\n\r\nRule one.\r\n');
  runInit(project, { agent: 'agents' });
  runInit(project, { agent: 'agents' });
  const agents = readFileSync(agentsPath(project), 'utf8');
  assert.ok(!/[^\r]\n/.test(agents), 'every newline is CRLF');
  assert.equal(count(agents, AGENTS_START), 1);
});

test('--agent claude writes only the skill; --agent agents only AGENTS.md', () => {
  const claude = tempProject();
  assert.deepEqual(runInit(claude, { agent: 'claude' }), [skillPath(claude)]);
  assert.ok(!existsSync(agentsPath(claude)));
  const agents = tempProject();
  assert.deepEqual(runInit(agents, { agent: 'agents' }), [agentsPath(agents)]);
  assert.ok(!existsSync(skillPath(agents)));
});

test('an unterminated depkill block is a usage error, and the file is left alone', () => {
  const project = tempProject();
  const text = `# Agents\n${AGENTS_START}\nhalf a block\n`;
  writeFileSync(agentsPath(project), text);
  assert.throws(() => runInit(project, { agent: 'agents' }), (error: unknown) => error instanceof DepkillError && /depkill:end/.test(error.message));
  assert.equal(readFileSync(agentsPath(project), 'utf8'), text);
});

/** Runs `main` with stdout/stderr captured. */
async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  const capture = (sink: string[]) => ((chunk: string | Uint8Array): boolean => {
    sink.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture(out);
  process.stderr.write = capture(err);
  try {
    const code = await main(argv);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test('cli: init defaults to all and reports the written files', async () => {
  const project = tempProject();
  const { code, stdout, stderr } = await run(['init', '--cwd', project.root]);
  assert.equal(code, 0, stderr);
  assert.ok(existsSync(skillPath(project)));
  assert.ok(existsSync(agentsPath(project)));
  assert.match(stdout, /Wrote .*SKILL\.md/);
  assert.match(stdout, /AGENTS\.md/);
});

test('cli: init --agent=claude and --json', async () => {
  const project = tempProject();
  const { code, stdout } = await run(['init', '--agent=claude', '--json', '--cwd', project.root]);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), { written: [skillPath(project)] });
  assert.ok(!existsSync(agentsPath(project)));
});

test('cli: init rejects an unknown agent or extra arguments with exit 2', async () => {
  const project = tempProject();
  for (const argv of [['init', '--agent', 'cursor'], ['init', '--agent'], ['init', 'extra'], ['init', '--force']]) {
    const { code, stderr } = await run([...argv, '--cwd', project.root]);
    assert.equal(code, 2, argv.join(' '));
    assert.match(stderr, /depkill: /);
  }
  assert.ok(!existsSync(agentsPath(project)));
});
