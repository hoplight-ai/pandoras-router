// channel.mjs — a claims file two KINDS of builder share, read and written before either one edits.
//
// WHY. Some repos have a second builder this router does not dispatch: another agent product, a
// person in another tool, a hosted coding service. It commits from somewhere else and cannot read the
// router's own claims ledger, and the router cannot see what it is about to edit. Two builders that
// cannot see each other's claims write the same file, or alter the same table, and one loses work.

// THE CHANNEL IS A FILE ON A BRANCH OF THE REPO'S OWN REMOTE, never the default branch. Both builders
// can already reach the remote, so no new service, key or table is needed. The default branch is ruled
// out because a push there deploys: every claim and every release would ship the site.
//
// THE LOCK IS THE REMOTE'S OWN COMPARE-AND-SWAP. A builder reads the file, checks for a conflict,
// adds its row and pushes. The router pushes a commit whose parent is the tip it read, so a push that
// lost a race is rejected as non-fast-forward; a builder writing through a hosting service's file API sends the blob hash it read, so a
// stale write is refused with a conflict. Either way the loser re-reads and re-checks. Nobody can add
// a row over a row they did not see.
//
// THIS MODULE IS PURE: text in, text out. The git half lives in channel-git.mjs so this one can be
// tested against fixtures and shared, statement for statement, with the public router.
//
// FORMAT — a markdown table under a marker, so a reader and a model can both edit it by hand:
//
//   <!-- table: claims -->
//   | id | builder | opened | paths | tables | what |
//   |---|---|---|---|---|---|
//   | other-20261027-users | other-agent | 2026-10-27T22:10:00Z | `lib/users.ts` | `db:app.users` | users table |
//
//   id       unique, letters, digits and . _ : - only; the release deletes the row with this id
//   builder  who holds it, one lower-case word
//   opened   ISO 8601 time the claim was taken
//   paths    repo-relative paths, space separated, each in backticks; `-` for none
//   tables   `db:<schema>.<table>` entries (lib/scope.mjs), space separated; `-` for none
//   what     one line, free text
//
// A row naming neither paths nor tables holds the WHOLE repo. A row this module cannot read holds the
// whole repo and never expires until somebody fixes it: an unreadable claim cannot be proved disjoint
// from anything, and widening is the safe direction.

// @ts-check
import { normalizeScope, scopesIntersect, applyExclusive, isTableEntry, WHOLE_REPO } from './scope.mjs';

/**
 * Past this many hours an open row has EXPIRED: it blocks nobody, the board says so, and any builder
 * may delete it. A builder that is still working past it writes a fresh row. Twelve hours, the same
 * window the router's own ledger uses for a stale claim.
 */
export const CHANNEL_EXPIRE_HOURS = 12;

export const CHANNEL_MARKER = '<!-- table: claims -->';
const HEADER = '| id | builder | opened | paths | tables | what |';
const SEPARATOR = '|---|---|---|---|---|---|';
const ID_RE = /^[A-Za-z0-9._:-]+$/;
const BUILDER_RE = /^[a-z0-9-]+$/;

/**
 * @typedef {{lineNo:number, raw:string, id:string|null, builder:string|null, opened:string|null,
 *   paths:string[], tables:string[], what:string, ageH:number|null, expired:boolean,
 *   malformed:boolean, problem:string|null}} ChannelRow
 */

/**
 * The file a channel starts as.
 * @param {string} repo
 * @param {number} [expireHours]
 */
export function initialChannelText(repo, expireHours = CHANNEL_EXPIRE_HOURS) {
  return [
    `# Who is editing ${repo} right now`,
    '',
    `Every builder of ${repo} reads this file before it edits and writes its own row here first.`,
    '',
    '1. Before your first edit, read this file from this branch.',
    '2. If an open row names a path or a table yours meets, stop. Do not edit. Say who holds it.',
    '   A path meets another when one is the other or sits inside it. `db:schema.table` names a table;',
    '   `db:schema` is every table in that schema.',
    '3. Otherwise add your row and save this file to this branch. If the save is refused because the',
    '   file changed since you read it, read it again and go back to step 2.',
    '4. After your last push, delete your row and save.',
    `5. A row older than ${expireHours} hours has expired. It blocks nobody; anyone may delete it and say so`,
    '   in the commit message.',
    '',
    CHANNEL_MARKER,
    HEADER,
    SEPARATOR,
    '',
  ].join('\n');
}

/** @param {string} cell */
function tokensOf(cell) {
  const c = String(cell ?? '').trim();
  if (!c || c === '-') return [];
  const ticked = [...c.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
  return (ticked.length ? ticked : c.split(/[\s,]+/)).map((t) => t.trim()).filter((t) => t && t !== '-');
}

/** @param {string} line */
function cellsOf(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/**
 * Locate the table: the marker, then its header and separator. -1 when there is no marker.
 * @param {string[]} lines
 */
function tableStart(lines) {
  const i = lines.findIndex((l) => l.trim() === CHANNEL_MARKER);
  if (i < 0) return -1;
  let j = i + 1;
  while (j < lines.length && lines[j].trim() === '') j++;
  return j;
}

/**
 * @param {string} text
 * @param {{now?:number, expireHours?:number}} [opts]
 * @returns {{rows:ChannelRow[], marker:boolean}}
 */
export function parseChannel(text, { now = Date.now(), expireHours = CHANNEL_EXPIRE_HOURS } = {}) {
  const lines = String(text ?? '').split('\n');
  const start = tableStart(lines);
  if (start < 0) return { rows: [], marker: false };
  /** @type {ChannelRow[]} */
  const rows = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('|')) break;
    const cells = cellsOf(line);
    if (cells[0]?.toLowerCase() === 'id' || /^[\s:|-]+$/.test(line)) continue;
    /** @type {ChannelRow} */
    const row = { lineNo: i + 1, raw: line, id: null, builder: null, opened: null, paths: [], tables: [], what: '', ageH: null, expired: false, malformed: false, problem: null };
    if (cells.length !== 6) {
      rows.push({ ...row, malformed: true, problem: `has ${cells.length} cells, not 6` });
      continue;
    }
    const [id, builder, opened, paths, tables, what] = cells.map((c) => c.replace(/^`|`$/g, '').trim());
    row.id = ID_RE.test(id) ? id : null;
    row.builder = builder.toLowerCase();
    row.opened = opened;
    row.what = what;
    const all = [...tokensOf(cells[3]), ...tokensOf(cells[4])];
    row.paths = all.filter((t) => !isTableEntry(t));
    row.tables = all.filter((t) => isTableEntry(t));
    const when = Date.parse(opened);
    if (!row.id) row.problem = `id "${id}" is not letters, digits and . _ : -`;
    else if (!BUILDER_RE.test(row.builder)) row.problem = `builder "${builder}" is not one lower-case word`;
    else if (Number.isNaN(when)) row.problem = `opened "${opened}" is not a readable time`;
    if (row.problem) {
      rows.push({ ...row, malformed: true });
      continue;
    }
    row.ageH = (now - when) / 3_600_000;
    row.expired = row.ageH > expireHours;
    rows.push(row);
  }
  return { rows, marker: true };
}

/**
 * The scope a row holds, normalized for comparison. Unreadable, or naming nothing: the whole repo.
 * @param {ChannelRow} row
 * @param {string|null} repo
 */
export function claimScope(row, repo) {
  if (row.malformed) return [WHOLE_REPO];
  const tokens = [...row.paths, ...row.tables];
  if (!tokens.length) return [WHOLE_REPO];
  const s = normalizeScope(tokens, repo);
  return s.length ? s : [WHOLE_REPO];
}

/**
 * Open rows whose scope meets `scope`. Expired rows never block. `excludeId` skips the caller's own
 * row; `ignoreBuilders` skips rows the caller already sees through another ledger.
 * @param {ChannelRow[]} rows
 * @param {{scope:string[], repo:string|null, exclusive?:string[], groups?:Map<string,string>|null,
 *   excludeId?:string|null, ignoreBuilders?:string[]}} o
 * @returns {Array<{row:ChannelRow, pairs:Array<[string,string]>}>}
 */
export function channelConflicts(rows, { scope, repo, exclusive = [], groups = null, excludeId = null, ignoreBuilders = [] }) {
  const mine = applyExclusive(scope, exclusive, groups).scope;
  const out = [];
  for (const row of rows) {
    if (row.expired) continue;
    if (excludeId && row.id === excludeId) continue;
    if (!row.malformed && row.builder && ignoreBuilders.includes(row.builder)) continue;
    const theirs = applyExclusive(claimScope(row, repo), exclusive, groups).scope;
    const x = scopesIntersect(mine, theirs);
    if (x.intersects) out.push({ row, pairs: x.pairs });
  }
  return out;
}

/**
 * One table row.
 * @param {{id:string, builder:string, opened:string, paths?:string[], tables?:string[], what?:string}} r
 */
export function renderRow(r) {
  const list = (/** @type {string[]|undefined} */ xs) => (xs && xs.length ? xs.map((x) => `\`${String(x).replace(/[`|]/g, '')}\``).join(' ') : '-');
  const what = String(r.what ?? '').replace(/[|\n\r]/g, ' ').trim() || '-';
  return `| ${r.id} | ${r.builder} | ${r.opened} | ${list(r.paths)} | ${list(r.tables)} | ${what} |`;
}

/**
 * Add a row. Refuses a file with no table and an id already present.
 * @param {string} text
 * @param {{id:string, builder:string, opened:string, paths?:string[], tables?:string[], what?:string}} row
 */
export function addRow(text, row) {
  if (!ID_RE.test(row.id)) throw new Error(`channel: id "${row.id}" is not letters, digits and . _ : -`);
  if (!BUILDER_RE.test(row.builder)) throw new Error(`channel: builder "${row.builder}" is not one lower-case word`);
  if (Number.isNaN(Date.parse(row.opened))) throw new Error(`channel: opened "${row.opened}" is not a readable time`);
  const lines = String(text ?? '').split('\n');
  const start = tableStart(lines);
  if (start < 0) throw new Error(`channel: the file has no ${CHANNEL_MARKER} table`);
  const { rows } = parseChannel(text);
  if (rows.some((r) => r.id === row.id)) throw new Error(`channel: a row with id "${row.id}" is already open`);
  let end = start;
  while (end < lines.length && lines[end].trim().startsWith('|')) end++;
  lines.splice(end, 0, renderRow(row));
  return lines.join('\n');
}

/**
 * Remove every row with this id. The removed lines are returned so the caller can print the undo.
 * @param {string} text
 * @param {string} id
 */
export function removeRow(text, id) {
  const lines = String(text ?? '').split('\n');
  const start = tableStart(lines);
  if (start < 0) return { text: String(text ?? ''), removed: [] };
  /** @type {string[]} */
  const removed = [];
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (i >= start && t.startsWith('|') && cellsOf(t)[0]?.replace(/^`|`$/g, '') === id) {
      removed.push(t);
      continue;
    }
    out.push(lines[i]);
  }
  return { text: out.join('\n'), removed };
}

/**
 * Board lines for one channel.
 * @param {ChannelRow[]} rows
 * @param {{repo:string, where:string, ownIds?:Set<string>, self?:string}} o
 *   `ownIds` are the ids the router's own ledger still holds; a row of the router's own builder that
 *   is not among them was left open by a close that did not release it.
 */
export function renderChannel(rows, { repo, where, ownIds = new Set(), self = 'router' }) {
  const L = [];
  const open = rows.filter((r) => !r.expired);
  L.push(`CLAIMS CHANNEL ON ${repo.toUpperCase()} (${where}) — ${open.length} open, ${rows.length - open.length} expired.`);
  for (const r of rows) {
    const age = r.ageH === null ? '?' : `${r.ageH.toFixed(1)}h`;
    const scope = [...r.paths, ...r.tables].join(' ') || '(whole repo)';
    let tag = '';
    if (r.malformed) tag = `  UNREADABLE: ${r.problem}; it holds the whole repo until fixed`;
    else if (r.expired) tag = '  EXPIRED: blocks nobody; delete the row';
    else if (r.builder === self && r.id && !ownIds.has(r.id)) tag = '  LEFT OPEN: no claim in the router\'s ledger holds it; release it';
    L.push(`  ${(r.builder ?? '?').padEnd(13)} ${String(r.id ?? '?').padEnd(30)} ${age.padStart(6)}  ${scope.slice(0, 90)}${r.what && r.what !== '-' ? `  — ${r.what.slice(0, 60)}` : ''}${tag}`);
  }
  return L;
}
