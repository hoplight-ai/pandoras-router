// @ts-check
// land.mjs — the pure half of `router land <lane>`: the merge message and the refusals. No git, no
// filesystem, so both are unit-tested.
//
// WHY A LANDING SCRIPT EXISTS: to audit completed work, so you can understand how and why it
// happened when you need to revert it or follow its logic. Everything a lane produces already
// exists — the brief, the report, the ledger row, the commits — except the LINK from a change on
// main back to the lane that made it. Dispatchers merging by hand sometimes write a merge commit
// and sometimes fast-forward, and a fast-forward dissolves the one boundary that says "these
// commits were this lane's". The in-scope gate is then reduced to guessing from parent order and
// reflogs, because nothing recorded the truth at the moment it was known.
//
// So: one merge commit per lane, whose message names the lane, the brief and the report; a LAND
// record in the ledger carrying the branch tip and the merge sha; and the branch LEFT WHERE IT
// WAS. Then every question has one lookup — change on main → merge commit → lane → report — and
// undoing a lane is one command: `git revert -m 1 <merge>`.

import path from 'node:path';
import { shellActive, typed } from './claims.mjs';

/**
 * Merge commits are usually exempt from a commit-label convention, on the grounds that git writes
 * them and nobody chose the wording. This merge's wording IS chosen. A landing is not a feature, a
 * fix or a proof; it is the act of putting one of those on main, and anything counting shipped work
 * should be able to tell the two apart.
 */
const short = (sha) => String(sha ?? '').slice(0, 8);

/** From where the reader is standing, with the forward slashes git takes on every OS. */
const fromHere = (dir, cwd) => (path.relative(cwd, dir) || '.').split(path.sep).join('/');

/**
 * A directory as it belongs in a printed command: relative to where the reader is standing, because
 * with $PANDORAS_ROOT set that need not be the workspace root, and quoted when it holds a character a
 * shell would split on. A path that quotes do not make safe is left out of the command (see `typed`),
 * and `pathNotice` is what the caller prints above it.
 *
 * @param {string} dir   absolute
 * @param {string} [cwd]
 */
export function commandPath(dir, cwd = process.cwd()) {
  return typed(fromHere(dir, cwd));
}

/**
 * The line that names a directory `commandPath` had to leave out, or null when it left out nothing.
 * Both ask about the same text: judged raw, the separator Windows uses reads as an unsafe character.
 *
 * @param {string} what  how to call it, "the repository"
 * @param {string} dir   absolute
 * @param {string} [cwd]
 */
export function pathNotice(what, dir, cwd = process.cwd()) {
  return shellActive(fromHere(dir, cwd))
    ? `${what} is at ${dir}; its path holds a character quotes do not make safe, so the commands below leave it out`
    : null;
}

/**
 * What is wrong with a command line, or null. `land` and `revert` both write to main, so an argument
 * they cannot place is refused rather than skipped: a misspelled `--dry-run` that is ignored merges.
 *
 * @param {string[]} args
 * @param {{flags:string[], valued?:string[]}} spec   `valued` flags take the argument after them
 * @returns {string|null}
 */
export function argRefusal(args, { flags, valued = [] }) {
  const lanes = [];
  for (let i = 0; i < args.length; i++) {
    if (valued.includes(args[i])) {
      if (!args[i + 1] || args[i + 1].startsWith('-')) return `${args[i]} needs a value after it.`;
      i++;
    } else if (args[i].startsWith('-')) {
      if (!flags.includes(args[i])) return `unknown option ${args[i]}.`;
    } else lanes.push(args[i]);
  }
  if (lanes.length > 1) return `one lane at a time, got ${lanes.length}: ${lanes.join(', ')}.`;
  return lanes.length ? null : 'no lane named.';
}

/**
 * The merge commit message. First line is a git merge subject — `Merge branch '<branch>' into main:
 * land lane <lane>, <brief title>` — and the body is the audit card. Every field is written even
 * when unknown, in words, so a reader never has to wonder whether a blank was a missing value or a
 * missing feature.
 *
 * WHY A MERGE SUBJECT AND NOT `<product>: <sentence> [<class>]`. A repo with a commit-msg hook that
 * enforces a class vocabulary refuses an invented class on every landing. Measured: the subject
 * `web: land lane x1, <title> [merge]` was refused with `"[merge]" is not a class`; the landing
 * swallowed the hook's output, printed "MERGE FAILED and was aborted", and sent the dispatcher to
 * resolve a conflict that did not exist — `git merge-tree` was clean.
 *
 * Such hooks conventionally exempt `Merge branch `, `Merge pull request ` and `Merge remote-tracking `
 * subjects, which is what git itself writes. So the landing writes what git writes, and the lane's
 * own commits keep carrying whatever label the repo requires.
 *
 * @param {{repo:string, lane:string, brief?:string|null, report?:string|null, branch:string, tip:string, scope?:string[]}} p
 */
export function landMessage({ repo, lane, brief = null, report = null, branch, tip, scope = [] }) {
  const title = brief ? brief.replace(/\.md$/i, '') : null;
  const subject = `Merge branch '${branch}' into main: land lane ${lane}${title ? `, ${title}` : ''}`;
  const scopeLine = scope && scope.length && !scope.includes('.') ? scope.join(' ') : '(whole repo)';
  return [
    subject,
    '',
    `Lane: ${lane}`,
    `Brief: ${brief ?? '(none found on the bridge)'}`,
    `Report: ${report ?? '(none named)'}`,
    `Branch: ${branch} @ ${short(tip)}`,
    `Scope: ${scopeLine}`,
    'Ledger: _handoffs/_lanes/LANES.md, the LAND record for this lane carries the branch tip and this merge sha',
    'Revert: git revert -m 1 <this merge sha>  (one command undoes the whole lane; the branch and its archive tag survive)',
    '',
    'Landed by the router. The branch was not moved: its tip stays the record of what this lane wrote.',
  ].join('\n');
}

/**
 * `--record` links a lane to a merge somebody made by hand, and `revert` later reverses whatever that
 * link names. So the merge has to be the one that put THIS lane on main: on main, not already
 * recorded for this lane or for another, with the branch tip inside what was merged in and not in main
 * before it. A branch that is gone cannot be measured, and the caller says so instead (`branchTip`
 * null). `tipAhead`: the merge took in a commit this branch builds on, so the branch may only have
 * grown since. `recordedFor`: another lane whose LAND record already names this merge.
 *
 * @param {{merge:string, lane:string, branch:string, parentCount:number, onMain:boolean, recorded:boolean, recordedFor?:string|null, branchTip:string|null, tipMergedIn:boolean, tipBefore:boolean, tipAhead?:boolean}} p
 * @returns {{ok:boolean, why:string|null}}
 */
export function recordRefusal({ merge, lane, branch, parentCount, onMain, recorded, recordedFor = null, branchTip, tipMergedIn, tipBefore, tipAhead = false }) {
  if (parentCount < 2)
    return { ok: false, why: `${merge} is not a merge commit (${Math.max(0, parentCount)} parent(s)). A LAND record points at the ONE merge that landed the lane; a fast-forward has no such commit and the ledger must not pretend it does.` };
  if (!onMain)
    return { ok: false, why: `${merge} is not on main, so it landed nothing there. Name the merge commit main actually carries.` };
  if (recorded)
    return { ok: false, why: `lane "${lane}" already has a LAND record for ${short(merge)}. A second one would leave \`revert\` unable to say which to reverse.` };
  if (branchTip && tipAhead && !tipMergedIn && !tipBefore && !recordedFor)
    return { ok: false, why: `${short(merge)} does not contain ${branch} as it stands now (${short(branchTip)}). If the branch gained commits after that merge, they are not on main and this record would hide that: land the rest with \`pandoras-router land ${typed(lane)}\`, which records its own merge, and know that \`revert\` will then undo that second merge only. If ${short(merge)} landed something else, find the right one with: git log --merges --first-parent main` };
  if (branchTip && !(tipMergedIn && !tipBefore))
    return { ok: false, why: `${short(merge)} is not the merge that landed ${branch}: ${tipBefore ? 'main already held the branch before it' : `it does not contain the branch tip ${short(branchTip)}`}. Recording it would make \`revert ${lane}\` undo somebody else's work. Find the right one with: git log --merges --first-parent main` };
  if (recordedFor)
    return { ok: false, why: `${short(merge)} is already recorded as the merge that landed lane "${recordedFor}". A second lane pointing at it would make \`revert ${typed(lane)}\` undo ${recordedFor}. Find this lane's own with: git log --merges --first-parent main` };
  return { ok: true, why: null };
}

/**
 * The refusals, in the order a dispatcher can act on them. Each `why` names the fix.
 *
 * `base` is the ref the fresh-base rule was measured against: `origin/main` normally, plain `main` in
 * a repo with no remote. It is only used to make the instruction runnable — a local-only repo told to
 * `git merge origin/main` gets an error, not a fix.
 *
 * @param {{branchless?:boolean, onMain?:boolean, dirty?:number, alreadyContained?:boolean, containsMain?:boolean, repo?:string, branch?:string, worktree?:string, base?:string}} p
 * @returns {{ok:boolean, why:string|null}}
 */
export function landRefusal({ branchless = false, onMain = true, dirty = 0, alreadyContained = false, containsMain = true, repo = 'the repo', branch = 'the branch', worktree = 'the lane worktree', base = 'origin/main' } = {}) {
  if (branchless)
    return { ok: false, why: `this lane ran in place with no branch (a root lane), so there is nothing to land. Its work is already where it lives; the report and the ledger row are its record.` };
  if (!onMain)
    return { ok: false, why: `${repo}'s own checkout is not on main. A landing merges INTO main from the repo's own working copy; check out main there first (never from inside a lane worktree, which this session must not stand in either).` };
  if (dirty > 0)
    return { ok: false, why: `${repo}'s main checkout has ${dirty} uncommitted change(s). A merge into a dirty tree mixes someone's half-finished edit into the landing. Commit or stash it first, or find out whose it is.` };
  if (alreadyContained)
    return { ok: false, why: `${branch} is already contained in main, so there is nothing to land. If it was landed by hand, record it with --record <merge sha> so the ledger carries the link; if main was fast-forwarded onto it, the lane's boundary is already lost and the ledger row can only say so.` };
  if (!containsMain)
    return { ok: false, why: `${branch} does not contain ${base}'s head (the fresh-base rule). Bring main into the lane first — from the lane worktree: git -C ${worktree} merge ${base} — build green there, then land. A landing merge never resolves that for the lane, because a conflict resolved here was never built anywhere.` };
  return { ok: true, why: null };
}
