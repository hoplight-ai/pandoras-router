// @ts-check
// md-table.mjs — read a markdown table that is tagged with an HTML comment marker.
//
// WHY A MARKER AND NOT "the first table after the heading". Headings get reworded. A policy file
// that changes meaning because someone improved a sentence is worse than no policy file, so the
// machine-read anchor is invisible to the reader and deliberately ugly:
//
//     <!-- table: repos -->
//
//     | repo | tier | ... |
//     |---|---|---|
//     | web  | 1    | ... |
//
// Column names come from the header row, lowercased and trimmed. Cell values are trimmed and
// stripped of surrounding backticks and bold markers, because a human writing a policy table will
// reach for `code style` and should not have to think about whether that breaks the parser.
//
// A missing marker is an ERROR, never an empty result. Silently reading zero rows out of a policy
// file is how a router ends up with no policy and no complaint.
//
// THE SAME RULE HOLDS ONE ROW AT A TIME. A table is read whole or refused, never read in part. Each
// of these used to drop data without a word, and in the exclusive table a dropped row is a path two
// lanes write at once: a second table under the same marker; a row left behind by a blank line, a
// comment, a sentence, a heading or a missing leading pipe; a cell past the last column; one column
// named twice. A cell that needs a literal pipe spells it `\|`, as markdown does.
//
// A SENTENCE ABOUT A MARKER IS NOT A MARKER. A policy file explains itself, so its prose may quote one.
// See isMarker below: when in doubt it is a marker, because a wrong yes is refused out loud and a wrong
// no is a table dropped in silence.

export function stripCell(s) {
  let t = String(s ?? '').trim();
  // `**bold**` then `` `code` ``, in that order, and only when they wrap the WHOLE cell.
  const bold = t.match(/^\*\*(.*)\*\*$/s);
  if (bold) t = bold[1].trim();
  const code = t.match(/^`(.*)`$/s);
  if (code) t = code[1].trim();
  return t;
}

/**
 * One table row. Every column is a string; `__line` is the row's 0-based line offset counted from
 * the text that follows the marker, not a line number in the file.
 * @typedef {Record<string,string> & {__line:number}} TableRow
 */

/**
 * @param {string} text  the whole markdown file
 * @param {string} name  the marker name, e.g. "repos"
 * @returns {Array<TableRow>}  one record per row, keyed by lowercased column name
 */
export function readTable(text, name) {
  const [m, second] = markersFor(text, name);
  if (!m) throw new Error(`md-table: no <!-- table: ${name} --> marker found`);
  const after = text.slice(m.index + m[0].length);
  if (second) throw new Error(`md-table: the <!-- table: ${name} --> marker appears twice, and only the first table would be read; merge the rows into one`);
  const lines = after.split('\n');

  let i = 0;
  while (i < lines.length && lines[i].trim() === '') i++;
  if (i >= lines.length || !lines[i].trim().startsWith('|'))
    throw new Error(`md-table: marker "${name}" is not followed by a table`);

  const header = splitRow(lines[i]).map((c) => stripCell(c).toLowerCase());
  const twice = header.find((h, k) => h && header.indexOf(h) !== k);
  if (twice) throw new Error(`md-table: table "${name}" names the column "${twice}" twice`);
  i++;
  if (i >= lines.length || !SEPARATOR.test(lines[i].trim()))
    throw new Error(`md-table: table "${name}" has no header separator row`);
  i++;

  const rows = [];
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim().startsWith('|')) break;
    const cells = splitRow(line);
    if (cells.slice(header.length).some((c) => c.trim()))
      throw new Error(`md-table: table "${name}" has a row with ${cells.length} cells under ${header.length} columns, and the extra would be dropped (write a literal pipe as \\|): ${shown(line)}`);
    const rec = /** @type {TableRow} */ ({});
    header.forEach((h, k) => {
      rec[h] = stripCell(cells[k] ?? '');
    });
    rec.__line = i;
    rows.push(rec);
  }
  if (!rows.length) throw new Error(`md-table: table "${name}" has a header but no rows`);

  refuseStrayRows(lines.slice(i), name);
  return rows;
}

const SEPARATOR = /^\|[\s:|-]+\|$/;

/** Whether `text` has a marker for this table; how a caller asks whether an optional table is there. */
export const hasTable = (text, name) => markersFor(text, name).length > 0;

const markersFor = (text, name) =>
  [...text.matchAll(new RegExp(`<!--\\s*table:\\s*${name}\\s*-->`, 'gi'))].filter((m) => isMarker(text, m));

/**
 * Whether a comment that reads like a marker is one, rather than a sentence mentioning one. Alone on
 * its line it always is, table or no table. With words around it, it is not when it is quoted as
 * `code`, or when no table comes under it.
 * @param {string} text
 * @param {RegExpMatchArray} m  the comment, matched in `text`
 */
export function isMarker(text, m) {
  const start = m.index ?? 0;
  const end = start + m[0].length;
  const before = text.slice(0, start).split('\n').pop() ?? '';
  const after = text.slice(end).split('\n', 1)[0];
  if (!/[\p{L}\p{N}]/u.test(before + after)) return true;
  if ((before.match(/`/g) ?? []).length % 2) return false;
  return tableUnder(text, m);
}

/** Whether a table comes after this comment, before the next heading or marker. */
export function tableUnder(text, m) {
  for (const line of text.slice((m.index ?? 0) + m[0].length).split('\n').slice(1)) {
    const t = line.replace(/^[\s>]+/, '').trim();
    if (SECTION.test(t)) return false;
    if (t.startsWith('|') || DELIMITER.test(t)) return true;
  }
  return false;
}

const SECTION = /^#|^<!--\s*table:/i;

/** The line under a table's header, outer pipes or not. It is what makes the line above it a header. */
const DELIMITER = /^(?=.*\|)(?=.*-)[\s:|-]+$/;

/**
 * What ended the table? A row that is not written like one, or one cut off from the rest, is still a
 * row to the person who typed it. Looked for down to the next marker, or the next table with a header
 * of its own. What is commented out or fenced as code is not a row.
 */
function refuseStrayRows(lines, name) {
  const visible = lines.join('\n')
    .replace(/<!--(?!\s*table:)[\s\S]*?-->|^[ \t]*```[\s\S]*?^[ \t]*```/gim, (s) => s.replace(/[^\n]+/g, ''))
    .split('\n');
  let touching = true; // nothing but comments between this line and the table's last row
  for (let k = 0; k < lines.length; k++) {
    const t = visible[k].trim();
    if (/^<!--\s*table:/i.test(t)) return;
    if (t.includes('|') && DELIMITER.test((visible[k + 1] ?? '').trim())) return;
    const heading = t.startsWith('#');
    if (t.startsWith('|') || (!heading && (touching || t.endsWith('|')) && splitRow(t).length > 1))
      throw new Error(`md-table: table "${name}" ends before this row, so it would be ignored: ${shown(lines[k])}`);
    if (t || !lines[k].trim()) touching = false;
  }
}

/** One line of the file, safe to print: short, and with no `user:password@` in it. */
const shown = (line) => line.trim().replace(/[^\s|`]*:[^\s|`]*@/g, '<credentials>@').slice(0, 120);

function splitRow(line) {
  const t = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return t.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|'));
}
