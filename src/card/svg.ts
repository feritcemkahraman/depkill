// The shareable card (1200×675) and the README badge: self-contained SVG (no fonts, images, links or scripts),
// system font stack, every text XML-escaped and cut to fit.
import { truncate } from '../util/term.js';
import { badgeValue, driftCaveat, evidenceLine, headline, statRows, ungatedCaveat, type CardInput } from './format.js';

const WIDTH = 1200;
const HEIGHT = 675;
const PAD = 64;
const CONTENT = WIDTH - 2 * PAD;
const SANS = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const COLORS = { bg: '#0d1117', panel: '#161b22', text: '#e6edf3', muted: '#8b949e', accent: '#ff7b72', good: '#3fb950', bad: '#f85149', warn: '#d29922' } as const;
/** Average glyph width of the sans stack, in em; used to decide when a line needs squeezing. */
const EM_WIDTH = 0.52;
const MAX_PROJECT = 60;
const MAX_NAME = 26;
const MAX_VIA = 28;
const SHOWN_REMOVED = 6;
const ROWS_PER_COLUMN = 4;

// XML 1.0 forbids C0 controls other than tab, LF and CR, lone surrogates and U+FFFE/U+FFFF.
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

/** Text safe inside an element or a double-quoted attribute. */
export function escapeXml(text: string): string {
  return text.replace(INVALID_XML, '').replace(/[&<>"']/g, (ch) => ENTITIES[ch]!);
}

type Attrs = Record<string, string | number | undefined>;

function attrs(values: Attrs): string {
  return Object.entries(values).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${escapeXml(String(v))}"`).join('');
}

/** Squeezes a line that would overflow `maxWidth` (estimated) instead of letting it run off the card. */
function fit(chars: number, size: number, maxWidth: number): Attrs {
  return chars * size * EM_WIDTH > maxWidth ? { textLength: maxWidth, lengthAdjust: 'spacingAndGlyphs' } : {};
}

/** `<text>` whose content is already escaped markup (escaped text and tspans). */
function text(values: Attrs, content: string): string {
  return `<text${attrs(values)}>${content}</text>`;
}

const length = (s: string): number => [...s].length;

function statBlock(row: { label: string; value: string; delta: string }, x: number, y: number): string {
  const deltaColor = row.delta.startsWith('+') ? COLORS.bad : row.delta === '±0' ? COLORS.muted : COLORS.good;
  const width = CONTENT / 2 - 24;
  return [
    text({ x, y, 'font-size': 18, fill: COLORS.muted, 'letter-spacing': 1 }, escapeXml(row.label)),
    text({ x, y: y + 48, 'font-size': 40, 'font-weight': 700, fill: COLORS.text, ...fit(length(row.value) + length(row.delta) * 0.7 + 1, 40, width) },
      `${escapeXml(row.value)}<tspan${attrs({ fill: deltaColor, 'font-size': 28, 'font-weight': 600 })}> ${escapeXml(row.delta)}</tspan>`),
  ].join('');
}

/** Cuts the middle of a long package name (`@scope/lo…ng-name`): scoped names that share a scope stay distinguishable. */
function middle(name: string, max: number): string {
  const chars = [...name];
  if (chars.length <= max) return name;
  const head = Math.floor((max - 1) * 0.4);
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - (max - 1 - head)).join('')}`;
}

function removedItem(item: CardInput['removed'][number]): { content: string; chars: number } {
  const name = `• ${middle(item.name, MAX_NAME)}`;
  if (item.stillInstalledVia === null) return { content: escapeXml(name), chars: length(name) };
  const via = `still via ${middle(item.stillInstalledVia, MAX_VIA)}`;
  return { content: `${escapeXml(name)}<tspan${attrs({ dx: 10, fill: COLORS.muted })}>${escapeXml(via)}</tspan>`, chars: length(name) + 2 + length(via) };
}

function removedList(input: CardInput, top: number): string {
  const shown = input.removed.slice(0, SHOWN_REMOVED).map(removedItem);
  const more = input.removed.length - SHOWN_REMOVED;
  const items = more > 0 ? [...shown, { content: escapeXml(`and ${more} more`), chars: 12 }] : shown;
  const size = 20;
  return items.map(({ content, chars }, i) => text({
    x: PAD + Math.floor(i / ROWS_PER_COLUMN) * (CONTENT / 2), y: top + (i % ROWS_PER_COLUMN) * 26, 'font-size': size,
    fill: i === SHOWN_REMOVED ? COLORS.muted : COLORS.text, ...fit(chars, size, CONTENT / 2 - 16),
  }, content)).join('');
}

function combinedCaveat(input: CardInput): string | null {
  const parts = [ungatedCaveat(input), driftCaveat(input)].filter((c): c is string => c !== null);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Plain-text summary for screen readers (`<desc>`). */
function description(input: CardInput, project: string): string {
  const stats = statRows(input).map((row) => `${row.label} ${row.value} (${row.delta})`).join('; ');
  const shown = input.removed.slice(0, SHOWN_REMOVED).map((r) => (r.stillInstalledVia === null ? truncate(r.name, MAX_PROJECT)
    : `${truncate(r.name, MAX_PROJECT)} (still via ${truncate(r.stillInstalledVia, MAX_PROJECT)})`));
  const more = input.removed.length - SHOWN_REMOVED;
  const removed = [...shown, ...(more > 0 ? [`and ${more} more`] : [])].join(', ');
  const caveat = combinedCaveat(input);
  return `${headline(input)} from ${project}: ${removed}. ${stats}.${caveat === null ? '' : ` ${caveat}.`} ${evidenceLine(input)}.`;
}

/**
 * The card: "depkill", the headline, a stat block per measured number (before → after and the change), the removed
 * packages (6 at most, then "and K more"), the un-gated removals / drift caveats (R50/I1), the evidence line (R36) and `npx depkill`. 1200×675, dark background.
 */
export function renderCard(input: CardInput): string {
  const project = truncate(input.projectName.replace(INVALID_XML, ''), MAX_PROJECT);
  const rows = statRows(input);
  const evidence = evidenceLine(input);
  const statTop = 262;
  const caveat = combinedCaveat(input);
  return [
    `<svg${attrs({ xmlns: 'http://www.w3.org/2000/svg', width: WIDTH, height: HEIGHT, viewBox: `0 0 ${WIDTH} ${HEIGHT}`, role: 'img', 'aria-labelledby': 'depkill-title depkill-desc', 'font-family': SANS })}>`,
    `<title id="depkill-title">${escapeXml(`depkill: ${headline(input)} from ${project}`)}</title>`,
    `<desc id="depkill-desc">${escapeXml(description(input, project))}</desc>`,
    `<rect${attrs({ width: WIDTH, height: HEIGHT, fill: COLORS.bg })}/>`,
    `<rect${attrs({ width: WIDTH, height: 6, fill: COLORS.good })}/>`,
    `<rect${attrs({ x: PAD - 24, y: statTop - 40, width: CONTENT + 48, height: 226, rx: 16, fill: COLORS.panel })}/>`,
    text({ x: PAD, y: 92, 'font-size': 30, 'font-weight': 700, fill: COLORS.accent }, 'depkill'),
    text({ x: WIDTH - PAD, y: 92, 'text-anchor': 'end', 'font-size': 20, fill: COLORS.muted, 'font-family': MONO }, 'npx depkill'),
    text({ x: PAD, y: 166, 'font-size': 56, 'font-weight': 700, fill: COLORS.text }, escapeXml(headline(input))),
    text({ x: PAD, y: 204, 'font-size': 22, fill: COLORS.muted }, escapeXml(project)),
    ...rows.map((row, i) => statBlock(row, PAD + (i % 2) * (CONTENT / 2), statTop + Math.floor(i / 2) * 104)),
    // R50: un-gated removals are in the totals; said right under them.
    ...(caveat === null ? [] : [text({ x: PAD, y: 478, 'font-size': 17, fill: COLORS.warn, ...fit(length(caveat), 17, CONTENT) }, escapeXml(caveat))]),
    text({ x: PAD, y: 506, 'font-size': 16, fill: COLORS.muted, 'letter-spacing': 2 }, 'REMOVED'),
    removedList(input, 532),
    text({ x: PAD, y: 646, 'font-size': 17, fill: COLORS.muted, ...fit(length(evidence), 17, CONTENT) }, escapeXml(evidence)),
    '</svg>',
    '',
  ].join('\n');
}

/** Shields-style flat badge: `depkill | −N deps`. */
export function renderBadge(removedCount: number): string {
  const label = 'depkill';
  const value = badgeValue(removedCount);
  const charWidth = 7;
  const left = label.length * charWidth + 12;
  const right = length(value) * charWidth + 12;
  const total = left + right;
  return [
    `<svg${attrs({ xmlns: 'http://www.w3.org/2000/svg', width: total, height: 20, role: 'img', 'aria-label': `${label}: ${value}` })}>`,
    `<title>${escapeXml(`${label}: ${value}`)}</title>`,
    `<rect${attrs({ width: total, height: 20, rx: 3, fill: '#555' })}/>`,
    `<rect${attrs({ x: left, width: right, height: 20, rx: 3, fill: '#2ea043' })}/>`,
    `<rect${attrs({ x: left, width: 4, height: 20, fill: '#2ea043' })}/>`,
    `<g${attrs({ fill: '#fff', 'text-anchor': 'middle', 'font-family': 'Verdana, Geneva, DejaVu Sans, sans-serif', 'font-size': 11 })}>`,
    text({ x: left / 2, y: 14 }, escapeXml(label)),
    text({ x: left + right / 2, y: 14 }, escapeXml(value)),
    '</g>',
    '</svg>',
    '',
  ].join('\n');
}
