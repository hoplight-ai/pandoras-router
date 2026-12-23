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
// lanes write at once: a second table under the same marker; a row left behind by a blank line or by
// a missing leading pipe; a cell past the last column; one column named twice. A cell that needs a
// literal pipe spells it `\|`, as markdown does.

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
  const marker = new RegExp(`<!--\\s*table:\\s*${name}\\s*-->`, 'i');
  const m = marker.exec(text);
  if (!m) throw new Error(`md-table: no <!-- table: ${name} --> marker found`);
  const after = text.slice(m.index + m[0].length);
  if (marker.test(after)) throw new Error(`md-table: the <!-- table: ${name} --> marker appears twice, and only the first table would be read; merge the rows into one`);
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

  // What ended the table? A row that is not written like one, or one cut off by a blank line, is
  // still a row to the person who typed it. A table of its own further down is not: it has a
  // separator line under its header.
  const direct = lines[i] ?? '';
  if (direct.trim() && !direct.trim().startsWith('<!--') && splitRow(direct).length > 1)
    throw new Error(`md-table: table "${name}" stops at a line that does not start with a pipe, so it and every row under it would be ignored: ${shown(direct)}`);
  while (i < lines.length && lines[i].trim() === '') i++;
  if ((lines[i] ?? '').trim().startsWith('|') && !SEPARATOR.test((lines[i + 1] ?? '').trim()))
    throw new Error(`md-table: table "${name}" is cut by a blank line, so the row after it would be ignored: ${shown(lines[i])}`);
  return rows;
}

const SEPARATOR = /^\|[\s:|-]+\|$/;

const shown = (line) => line.trim().slice(0, 120);

function splitRow(line) {
  const t = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return t.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|'));
}
