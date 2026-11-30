/** Terminal helpers: color decisions, ANSI styling, byte formatting and plain-text tables. */

const ANSI = /\u001b\[[0-9;]*m/g;
const STYLES = { bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], cyan: [36, 39] } as const;
export type Style = keyof typeof STYLES;

/** Color only when writing to a TTY and `NO_COLOR` is not set (any value disables it). */
export function colorEnabled(stream: { isTTY?: boolean } = process.stdout): boolean {
  return stream.isTTY === true && process.env.NO_COLOR === undefined;
}

/** Terminal width for layout: the TTY's columns, else `fallback`. */
export function terminalWidth(fallback = 100): number {
  const columns = process.stdout.isTTY ? process.stdout.columns : undefined;
  return typeof columns === 'number' && columns > 0 ? columns : fallback;
}

/** Wraps `text` in an ANSI style when `enabled`. */
export function paint(style: Style, text: string, enabled: boolean): string {
  if (!enabled) return text;
  const [open, close] = STYLES[style];
  return `\u001b[${open}m${text}\u001b[${close}m`;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

/** Display width ignoring ANSI escapes (one column per code point). */
export function visibleWidth(text: string): number {
  return [...stripAnsi(text)].length;
}

/** Cuts plain `text` to at most `max` columns, marking the cut with `…`. */
export function truncate(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return max <= 1 ? chars.slice(0, max).join('') : `${chars.slice(0, max - 1).join('')}…`;
}

/** `999 B`, `2.0 KB`, `5.0 MB`, `1.2 GB` (1024-based). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

export interface Column {
  header: string;
  align?: 'left' | 'right';
}

/**
 * Lays out `rows` under `columns`, two spaces between columns, no trailing spaces.
 * Cells may contain ANSI styling; widths are measured on visible text.
 */
export function renderTable(columns: Column[], rows: string[][]): string[] {
  const widths = columns.map((col, i) => Math.max(visibleWidth(col.header), ...rows.map((row) => visibleWidth(row[i] ?? ''))));
  const line = (cells: string[]): string =>
    cells
      .map((cell, i) => {
        const pad = ' '.repeat(widths[i]! - visibleWidth(cell));
        return columns[i]!.align === 'right' ? pad + cell : cell + pad;
      })
      .join('  ')
      .trimEnd();
  return [line(columns.map((col) => col.header)), ...rows.map(line)];
}
