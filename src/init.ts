// `init`: installs depkill's agent instructions into a project — the Claude Code skill
// (`.claude/skills/depkill/SKILL.md`) and/or a marked section in `AGENTS.md` (read by Codex, Cursor and other agents).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DepkillError, type ProjectInfo } from './types.js';

export type InitAgent = 'claude' | 'agents' | 'all';
export const INIT_AGENTS: readonly InitAgent[] = ['claude', 'agents', 'all'];

export const AGENTS_START = '<!-- depkill:start -->';
export const AGENTS_END = '<!-- depkill:end -->';

// Shipped with the package (`files` includes `skills`); resolved from dist/src/init.js.
const SKILL_SOURCE = new URL('../../skills/depkill/SKILL.md', import.meta.url);
const SECTION_SOURCE = new URL('../../skills/AGENTS.section.md', import.meta.url);

const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

function bundled(url: URL): string {
  try {
    return toLf(readFileSync(fileURLToPath(url), 'utf8'));
  } catch (error) {
    throw new DepkillError(`depkill is missing its bundled ${fileURLToPath(url)} (${error instanceof Error ? error.message : String(error)}); reinstall depkill.`);
  }
}

function unterminated(file: string): DepkillError {
  return new DepkillError(`${file} has "${AGENTS_START}" without a matching "${AGENTS_END}"; fix or remove the depkill block, then run depkill init again.`);
}

/**
 * `text` (LF line endings) with the depkill block replaced by `block` — or appended when there is none. Later
 * duplicate blocks (e.g. from a merge) are dropped so exactly one remains; everything else is kept as is.
 * DepkillError when a start marker has no end marker.
 */
export function upsertBlock(text: string, block: string, file: string): string {
  let out = '';
  let rest = text;
  let placed = false;
  for (let start = rest.indexOf(AGENTS_START); start !== -1; start = rest.indexOf(AGENTS_START)) {
    const end = rest.indexOf(AGENTS_END, start);
    if (end === -1) throw unterminated(file);
    out += placed ? rest.slice(0, start).trimEnd() : `${rest.slice(0, start)}${block}`;
    placed = true;
    rest = rest.slice(end + AGENTS_END.length);
  }
  if (placed) return `${out}${rest}`;
  const body = text.trimEnd();
  return body === '' ? `${block}\n` : `${body}\n\n${block}\n`;
}

interface PendingWrite {
  file: string;
  content: string;
}

function skillWrite(root: string): PendingWrite {
  return { file: join(root, '.claude', 'skills', 'depkill', 'SKILL.md'), content: bundled(SKILL_SOURCE) };
}

function agentsWrite(root: string): PendingWrite {
  const file = join(root, 'AGENTS.md');
  const block = `${AGENTS_START}\n${bundled(SECTION_SOURCE).trim()}\n${AGENTS_END}`;
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const updated = upsertBlock(toLf(existing), block, file);
  // An AGENTS.md written with CRLF keeps CRLF.
  return { file, content: existing.includes('\r\n') ? updated.replace(/\n/g, '\r\n') : updated };
}

/**
 * Installs the agent instructions into `project.root` and returns the written paths (absolute):
 * `claude` copies the bundled skill to `.claude/skills/depkill/SKILL.md` (overwritten on every run); `agents` puts
 * the bundled section between `<!-- depkill:start -->` / `<!-- depkill:end -->` in `AGENTS.md`, replacing an existing
 * block and keeping everything else (idempotent); `all` does both. DepkillError (exit 2) on an unterminated block.
 */
export function runInit(project: ProjectInfo, opts: { agent: InitAgent }): string[] {
  // Everything is prepared before anything is written: a malformed AGENTS.md leaves the project untouched.
  const writes: PendingWrite[] = [];
  if (opts.agent === 'claude' || opts.agent === 'all') writes.push(skillWrite(project.root));
  if (opts.agent === 'agents' || opts.agent === 'all') writes.push(agentsWrite(project.root));
  for (const { file, content } of writes) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return writes.map((w) => w.file);
}
