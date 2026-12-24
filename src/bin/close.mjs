#!/usr/bin/env node
// @ts-check
// close.mjs — the close. An agent says it finished; this finds out.
//
// THE WHOLE IDEA. A worker's word for its own completion is the least reliable signal in the
// system, and it is the one almost every orchestrator trusts. This trusts none of it. It measures
// the repository, the build, the deployed surface, the declared file scope and the report's own
// text, and it grades. DONE requires every gate to pass. Anything else is PARTIAL, with the
// failing gates named.
//
// A SKIP IS NOT A PASS. Every gate that could not measure says so in those words, and a skip never
// grades DONE. That single rule is most of the value here: the failure mode of a verification
// system is not a wrong answer, it is a soft dash that everybody learns to read as green.
//
// USAGE
//   pandoras-router close <lane>                       measure only, write nothing
//   pandoras-router close <lane> --apply                also rename the brief, record the CLOSE and
//                                                       release the lane's claim, the last two under
//                                                       the state lock in one section
//   pandoras-router close <lane> --no-build             skip the build (records skip, not a pass)
//   pandoras-router close <lane> --proof "<string>"     the string the string form looks for,
//                                                       overriding the liveness row's `expect`;
//                                                       unused, and said so, under any other form
//
// THE GATES
//   merged        main holds everything the lane did to every path it touched (content, not ancestry),
//                 and nothing is left uncommitted in the lane's worktree
//   green         the branch contains the base's head, then `npm run build` in the lane's own
//                 checkout exited 0 inside the time limit (lib/build.mjs)
//   live          the proof the repo's `verify` column names ran and passed (sha, header, string,
//                 script), or the column says none
//   renamed       the brief carries a closed prefix, so the next dispatch does not fire it again
//   in-scope      every path the branch touched is inside the scope the lane declared at open
//   findings      every `FINDING:` line carries a fix, a size and an owner
//   no-side-files no new REFERENCE-/SWEEP-/TRIAGE- file appeared during this lane's window
//
// Gates this driver deliberately does NOT run: anything that writes to a tracker. A close reports;
// filing is a separate, explicit act.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadPolicy, repoPolicy } from '../lib/policy.mjs';
import { loadPrefixes, classify } from '../lib/prefixes.mjs';
import { readLanes, recordClose, laneKey, reportedUnlandedVerdict, reportOnBridge } from '../lib/lanes.mjs';
import { releaseClaim } from '../lib/claims.mjs';
import { withLock } from '../lib/lock.mjs';
import { git, gitRaw, repoDirFor, isRepo } from '../lib/gitread.mjs';
import { probeLiveness, probeShaEcho, probeHeaderEcho, scriptProofVerdict, LIVE_SKIPPED } from '../lib/liveness.mjs';
import { parseFindingLines, findingsGateVerdict, ownerDecisionLines } from '../lib/finding-lines.mjs';
import { SIDE_FILE_RE, sideFileAllowed, extractBriefTitle, noSideFilesVerdict } from '../lib/side-files-gate.mjs';
import { findStatus } from '../lib/report-check.mjs';
import {
  gradeMerge, gradeGates, isBranchless, briefMatchesLaneOrKey,
  renameOnCloseVerdict, classifyPartialKind, partialStatusLabel,
  closeReportRefusal, inScopeVerdict, scopeCompliance, scopeDiffPlan,
  liveShaVerdict, verifyFormLabel, laneCommitFor, freshBaseFromRevList,
} from '../lib/close.mjs';
import { buildPlan, runBuild, resolveNpm } from '../lib/build.mjs';
import { arrive, both, does, follow, hunks, isCut, isLive, join, linesIn, linesOf, marksOf, same, stands, takenBack, token, turned, workOf, worded } from '../lib/survival.mjs';

// THE WORKSPACE ROOT is the directory holding `_handoffs/` and your repos. It is NEVER the
// package's own install location, so it comes from $PANDORAS_ROOT or the current directory.
const ROOT = path.resolve(process.env.PANDORAS_ROOT || process.cwd());
const BRIDGE = path.join(ROOT, '_handoffs');

const has = (args, name) => args.includes(name);

// ── READING PATHS OUT OF GIT ──────────────────────────────────────────────────────────────────
//
// `-z`, because without it git prints a non-ASCII name quoted and escaped, and no later read finds a
// file by that spelling: a lane whose only file had an accent in its name read as merged. No rename
// detection, because a rename is listed by its new name alone and the file it took away is touched
// too. Submodules are named whatever .gitmodules says to ignore.
const RAW = ['-z', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none'];

// One version of one path is its mode and object together: a mode change, or a file swapped for a symlink,
// can keep the same blob. A path that is not there is ''.
const version = (mode, id) => (/^0+$/.test(mode) ? '' : `${mode} ${id}`);

/**
 * Raw diff output as one entry per path written: the version in each parent, and the version left.
 * @returns {Array<{commit:string, path:string, before:string[], after:string}>|null} null when git could not say
 */
function rawWrites(out) {
  if (out === null) return null;
  const found = [];
  const tokens = out.split('\0');
  for (let i = 0, commit = ''; i < tokens.length; i++) {
    const said = tokens[i].trim();
    const n = /^:*/.exec(said)?.[0].length ?? 0; // one colon per parent
    if (!n) { commit = said || commit; continue; }
    const f = said.slice(n).split(' ');
    found.push({ commit, path: tokens[++i], before: Array.from({ length: n }, (_, k) => version(f[k], f[n + 1 + k])), after: version(f[n], f[2 * n + 1]) });
  }
  return found;
}
/** What git answers to `input`, as bytes, or null. */
function ask(dir, args, input) {
  const r = spawnSync('git', ['-C', dir, '--no-optional-locks', ...args], { input, maxBuffer: 1024 * 1024 * 1024 });
  return r.error || r.status !== 0 ? null : r.stdout;
}

/**
 * Each path's version in one tree. A path the tree does not have is absent from the map. null means git
 * could not say. Asked for in batches, because one process per path is slow and one command line
 * holding every path is too long on Windows.
 */
function treeVersions(dir, rev, paths) {
  const out = new Map();
  for (let i = 0; i < paths.length;) {
    const batch = [];
    for (let size = 0; i < paths.length && (!batch.length || size + paths[i].length < 6000); i++) { batch.push(paths[i]); size += paths[i].length + 3; }
    const listed = gitRaw(dir, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', rev, '--', ...batch]);
    if (listed === null) return null;
    for (const e of listed.split('\0').filter(Boolean)) {
      const [mode, , id] = e.slice(0, e.indexOf('\t')).split(' ');
      out.set(e.slice(e.indexOf('\t') + 1), version(mode, id));
    }
  }
  return out;
}

// ── WHAT THE LANE OWES ────────────────────────────────────────────────────────────────────────
//
// THE RULE. Main has the lane's work on a path when git's own record shows the lane's newest work on it
// arriving there, and no later commit of main's touched the places where it stands.
//
//   its own commits   what the branch holds and main does not; and for each commit the branch has been at
//                     that is on main now, what that commit brought there. Off main's own line that is
//                     everything the oldest merge on the line that contains it did not already have. On the
//                     line it is the lane's only if the branch's reflog says the lane made it there: a
//                     fast-forward or a rebase onto main moves the branch without making anything. A LAND
//                     record names a commit the branch was at when the reflog cannot. Commits a rebase or a
//                     reset left out of the branch count once main has held what they did.
//   arrival           a merge that has the lane's commit behind it, or a commit of main's own line that
//                     changed the path (a squash, a rebase or a cherry-pick leaves nothing in the graph), and
//                     that left the path in a version the lane had, or in the one a clean merge of the lane's
//                     commit into the version before it gives. A squash may carry somebody else's edit
//                     elsewhere in the file as well: then each change of the clean merge is one of its own,
//                     exactly. A line that merely is there proves nothing: code repeats itself.
//   survival          by position (lib/survival.mjs). The lines the lane wrote, and the gaps where it took
//                     lines out, are followed from commit to commit. Somebody else's commit that changes one
//                     of those lines, or puts the old ones back into the gap, took the work back; another that
//                     undoes exactly that gives it back. So did one after which the file has half of the lines
//                     again that were nowhere in it once the lane had taken them out, wherever they are now.
//                     Main back at a version it had before the work came took it back as well. Two blocks the
//                     lane swapped are both its work. What the lane changes again itself it supersedes.
//   an undo           of the lane's own work, before main had it, is nothing to land. An undo of anybody
//                     else's, in a commit or in the merge that brought it, is work of the lane's like any other.
//
// The same marks are followed through the lane's own commits and the merges it made, so what a pull took out
// of the branch again is not mistaken for the lane's own change of mind.
//
// MERGED: all of it arrived and stands. NOT-MERGED: some never arrived, or the lane has undone work that main
// still holds. MAIN-MOVED: it arrived, and somebody else has changed it since. UNTOUCHED: nothing to land.
// UNMEASURED: git could not read the path, and the skip names it. When it is the commits that cannot be told
// apart, `why` says so and the caller records a skip.

/** Versions as lines, their blobs read from git in batches. `lines` throws for one git could not give. */
function linesReader(repoDir) {
  const known = new Map();
  const load = (versions) => {
    const want = [...new Set(versions)].filter((v) => !known.has(v));
    for (const v of want) known.set(v, v.startsWith('100') ? null : linesOf(v));
    const blobs = want.filter((v) => v.startsWith('100'));
    for (let i = 0; i < blobs.length; i += 500) {
      const batch = blobs.slice(i, i + 500);
      const said = ask(repoDir, ['cat-file', '--batch'], batch.map((v) => `${v.split(' ')[1]}\n`).join(''));
      if (!said) continue;
      let at = 0;
      for (const v of batch) {
        const head = said.indexOf(10, at) + 1;
        const size = / blob (\d+)$/.exec(said.toString('latin1', at, head - 1))?.[1];
        at = head;
        if (size === undefined) continue;
        at += Number(size);
        known.set(v, linesOf(v, said.toString('latin1', head, at))); // latin1, so that every byte survives
        at++;
      }
    }
  };
  const lines = (v) => { load([v]); const l = known.get(v); if (!l) throw new Error(`git could not read ${v}`); return l; };
  /** A version no commit has, under a name of its own. */
  const made = (name, text) => { known.set(name, text); return name; };
  return { load, lines, made };
}

const MAIN = '(?:refs\\/(?:heads|remotes)\\/)?(?:origin\\/)?main';
// What git writes in a branch's reflog. Only the start of an entry is git's: the rest can be a commit
// subject, and a subject may say anything.
const MADE_HERE = /^(?:commit|cherry-pick|am|revert)\b/;
const MERGED_IN = /^(?:merge|pull)\b[^:]*: Merge made/;
const REBASED = /^(?:rebase|pull)\b[^:]*\bfinish[^:]*: \S+ onto ([0-9a-f]{40,64})$/;
const BARE_PULL = /^pull(?: -\S+)*(?: origin)?: Fast-forward$/;
const BROUGHT_MAIN = new RegExp(`^(?:(?:merge|pull)(?: [^: ]+)* ${MAIN}: Fast-forward|branch: (?:Created|Reset) from ${MAIN}|branch: Reset to ${MAIN}|reset: moving to ${MAIN})$`);

/**
 * Every path the lane owes, compared with main. `touched` is every path its commits changed, for the scope
 * gate, and which pass of a resumed lane changed it last, null when git does not say. `pastLand` says the
 * lane has work that is not in the merge its LAND record names, so that merge no longer stands for all of it.
 * @returns {{paths: Array<{path:string, verdict:string, beside?:boolean}>, touched: Array<{path:string, newest:boolean|null}>, why: string|null, pastLand: boolean}}
 */
function laneChanges({ repoDir, rec, tip, base, BASE, baseSha }) {
  const unread = { paths: [], touched: [], why: 'git could not list the paths this branch touched', pastLand: false };
  const lines = (args) => git(repoDir, args)?.split('\n').filter(Boolean) ?? null;
  const commitOf = (rev) => (rev ? git(repoDir, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]) : null);
  const inside = (a, b) => git(repoDir, ['merge-base', '--is-ancestor', a, b]) !== null;
  const since = rec.base ? [`^${rec.base}`] : [];
  const contained = base === tip;

  const mainLine = lines(['rev-list', '--first-parent', baseSha, ...since]);
  const onMain = lines(['rev-list', '--topo-order', baseSha, ...since]);
  const ofBranch = lines(['rev-list', tip, ...since]);
  // Each entry as `<commit> refs/heads/x@{<seconds>} <what git said>`.
  const reflog = lines(['reflog', 'show', '--date=unix', '--format=%H %gd %gs', `refs/heads/${rec.branch}`])
    ?.map((l) => /^(\S+) .*?@\{(\d+)\S*\} ?(.*)$/.exec(l)).filter((m) => m !== null).map(([, commit, at, said]) => ({ commit, at: Number(at) * 1000, said }));
  if (!mainLine || !onMain || !ofBranch || !reflog) return unread;
  const inMain = new Set(onMain);
  const inBranch = new Set(ofBranch);
  const shared = new Set(ofBranch.filter((c) => inMain.has(c)));

  // ---- its own commits
  const own = new Set(contained ? [] : lines(['rev-list', tip, `^${baseSha}`, ...since]));
  const seen = new Set(); // commits on main already accounted for
  const landings = []; // a commit of the lane's, and the commit on main's own line that brought it there
  /** The merge on main's own line that brought `at` there, and what came with it. false: git could not say. */
  const landed = (at) => {
    const after = new Set(lines(['rev-list', '--ancestry-path', baseSha, `^${at}`]) ?? []);
    const merge = mainLine.findLast((c) => after.has(c));
    const [side, mine] = merge ? [lines(['rev-list', merge, `^${merge}^1`]), lines(['rev-list', at, `^${merge}^1`])] : [null, null];
    if (!merge || !side || !mine) return false;
    for (const c of side) seen.add(c);
    for (const c of mine) own.add(c);
    landings.push({ src: at, merge });
    return true;
  };

  // A bare pull brings main in only when main is what the branch follows. Otherwise it is the lane's own
  // branch, pushed from another checkout.
  const follows = git(repoDir, ['for-each-ref', '--format=%(upstream)', `refs/heads/${rec.branch}`]);
  const broughtMain = (said) => BROUGHT_MAIN.test(said) || (BARE_PULL.test(said) && new RegExp(`^${MAIN}$`).test(follows ?? ''));
  const brought = new Set(); // commits the branch only moved to, because main was there
  const unexplained = new Map(); // commit -> where the branch was reset to after it had been there
  const resets = [];
  for (const { commit, said } of rec.base ? reflog : []) {
    if (shared.has(commit) && !seen.has(commit)) {
      const onto = REBASED.exec(said)?.[1];
      if (broughtMain(said) || onto === commit) brought.add(commit);
      else if (!mainLine.includes(commit)) { if (!landed(commit)) return unread; }
      else if (!onto && !MADE_HERE.test(said) && !MERGED_IN.test(said)) unexplained.set(commit, [...resets]);
      else {
        // A merge the lane made of main has the neighbours' files on its other side, not on its first.
        const [, second] = lines(['rev-parse', `${commit}^@`]) ?? [];
        const subject = second ? `${said}\n${git(repoDir, ['log', '-1', '--format=%s', commit])}` : '';
        const ofMain = new RegExp(`^merge ${MAIN}:|^Merge (?:remote-tracking )?branch '${MAIN}'`, 'm').test(subject);
        const mine = lines(['rev-list', commit, `^${onto ?? (ofMain ? second : `${commit}^1`)}`]);
        if (!mine) return unread;
        for (const c of mine) { seen.add(c); own.add(c); }
        landings.push({ src: commit, merge: commit });
      }
    }
    if (/^reset: moving to /.test(said)) resets.push(commit);
  }
  // The reflog says where the lane itself was inside a landing, which a LAND record written for a merge of
  // another branch does not, so the records only fill in what it left out.
  const named = [];
  for (const land of rec.landed ?? []) {
    const [merge, at] = [commitOf(land.merge), commitOf(land.tip)];
    if (!merge || !inMain.has(merge)) continue;
    const there = at && inside(at, merge) && !inside(at, `${merge}^1`) ? at : commitOf(`${merge}^2`);
    if (there && !seen.has(there) && !landed(there)) return unread;
    if (there) named.push(there);
  }
  const left = rec.base ? reflog.filter((e) => (MADE_HERE.test(e.said) || MERGED_IN.test(e.said)) && !inBranch.has(e.commit) && !inMain.has(e.commit)).map((e) => e.commit).slice(0, 500) : [];

  // ---- what each commit left
  const written = new Map(); // commit -> when it was written, and its subject: what a rebase keeps
  const bases = rec.base ? [] : [base, ...landings.map((l) => git(repoDir, ['merge-base', `${l.merge}^1`, l.src]))].filter((c) => c !== null);
  const floor = rec.base ? since : [`^${git(repoDir, ['merge-base', '--octopus', ...bases]) ?? base}`];
  const graph = new Map(lines(['log', '--topo-order', '--format=%H%x09%P%x09%at %s', '--ignore-missing', baseSha, tip, ...named, ...left, ...floor])?.map((l) => {
    const [c, parents, ...stamp] = l.split('\t');
    written.set(c, stamp.join('\t'));
    return [c, parents.split(' ').filter(Boolean)];
  }));
  // In the order made, each with the time the branch first held it.
  const made = new Map();
  for (const { commit, at } of [...reflog].reverse().concat([...named, tip].map((commit) => ({ commit, at: NaN, said: '' })))) {
    for (const stack = [commit]; stack.length;) {
      const c = stack[stack.length - 1];
      const next = made.has(c) ? undefined : graph.get(c)?.find((p) => graph.has(p) && !made.has(p));
      if (next) stack.push(next);
      else { if (graph.has(c) && !made.has(c)) made.set(c, at); stack.pop(); }
    }
  }
  const history = [...made.keys()].filter((c) => own.has(c) || (!inBranch.has(c) && !inMain.has(c))).reverse();
  const lanes = new Set(history);
  const order = new Map(onMain.map((c, i) => [c, i]));
  const line = new Map(mainLine.map((c, i) => [c, i]));
  const memo = (fn) => { const known = new Map(); return (/** @type {string} */ key) => { if (!known.has(key)) known.set(key, fn(key)); return known.get(key); }; };
  /** The lane's commits up to this one, and the newest commit of main's that they stand on. */
  const upTo = memo((c) => {
    const mine = new Set([c]);
    let on = null;
    for (const at of mine) for (const p of graph.get(at) ?? []) {
      if (lanes.has(p)) mine.add(p);
      else if (on === null || (order.get(p) ?? Infinity) < (order.get(on) ?? Infinity)) on = p;
    }
    return { mine, on };
  });
  const wrote = history.length ? rawWrites(gitRaw(repoDir, ['log', '-c', '--topo-order', '--format=%H', ...RAW, tip, ...named, ...left, ...since, '--ignore-missing'])) : [];
  const heads = [...new Set([tip, ...landings.map((l) => l.src)])].filter((c) => lanes.has(c));
  const nets = heads.map((c) => { const { on } = upTo(c); return on ? rawWrites(gitRaw(repoDir, ['diff', ...RAW, on, c])) : []; });
  if (!wrote || nets.includes(null)) return unread;
  const by = new Map(); // path -> the lane's commits that wrote it
  for (const w of [...wrote, ...nets.flatMap((n, i) => n.map((w) => ({ ...w, commit: heads[i] })))]) {
    if (lanes.has(w.commit) && !(by.get(w.path)?.includes(w.commit))) by.set(w.path, [...(by.get(w.path) ?? []), w.commit]);
  }
  // A file only the landing merge itself changed is on main because of it.
  const extra = [];
  for (const { src, merge } of landings) {
    if (commitOf(`${merge}^2`) !== src || commitOf(`${merge}^3`)) continue;
    const added = rawWrites(gitRaw(repoDir, ['diff', ...RAW, `${merge}^1`, merge]))?.filter((w) => !by.has(w.path));
    const had = added && treeVersions(repoDir, src, added.map((w) => w.path));
    if (!had) return unread;
    extra.push(...added.filter((w) => w.after !== (had.get(w.path) ?? '')).map((w) => ({ path: w.path, commit: merge })));
  }
  const all = [...new Set([...by.keys(), ...extra.map((w) => w.path)])];

  // ---- does main have it
  const parents = (c) => graph.get(c) ?? [];
  // What every commit since OPEN left in place of its first parent's version.
  const wanted = new Set(all);
  const writes = new Map(); // commit -> path -> its version
  const versions = new Map(); // path -> every version it has had
  const said = all.length ? ask(repoDir, ['diff-tree', '--stdin', '--root', '-r', ...RAW], [...graph].map(([c, [first = '']]) => `${c} ${first}\n`).join('')) : '';
  if (said === null) return unread;
  for (const { commit, path, before, after } of rawWrites(said.toString()) ?? []) {
    if (!wanted.has(path)) continue;
    if (!writes.has(commit)) writes.set(commit, new Map());
    writes.get(commit).set(path, after);
    if (!versions.has(path)) versions.set(path, new Set());
    versions.get(path).add(before[0]).add(after);
  }
  const trees = memo((rev) => treeVersions(repoDir, rev, all));
  const versionIn = (rev, path) => {
    const tree = trees(rev);
    if (!tree) throw new Error('git could not list a tree');
    return tree.get(path) ?? '';
  };
  /** How recent a commit of main's own line each commit has behind it: its number, counted from main's head. */
  const behind = new Map();
  for (const c of [...graph.keys()].reverse()) behind.set(c, line.get(c) ?? Math.min(Infinity, ...parents(c).map((p) => behind.get(p) ?? Infinity)));
  /**
   * The tree git's own merge of two commits gives, and what did not come out clean. Null when this git cannot say.
   * It moves nothing: what it writes are loose objects that nothing refers to, which git sweeps up in its own time.
   */
  const merges = memo((pair) => {
    const r = spawnSync('git', ['-C', repoDir, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ...pair.split(' ')], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const [tree, ...conflicts] = r.status === 0 || r.status === 1 ? r.stdout.split('\0') : [];
    return /^[0-9a-f]{40,64}$/.test(tree ?? '') ? { tree, conflicts: new Set(conflicts) } : null;
  });

  const forks = memo((pair) => git(repoDir, ['merge-base', ...pair.split(' ')]));
  // Looking for what a squash was made of can ask git about every pair of commits. Past this many it is not found.
  let questions = 500;
  const reader = linesReader(repoDir);
  /** Where the lane's work on one path stands at any commit. */
  const follower = (path) => {
    const { lines } = reader;
    const between = memo((pair) => { const [a, b] = pair.split('\n').map(lines); return hunks(a, b); });
    // Always worked out in the same direction, so that undoing a change is exactly its opposite.
    const diff = (a, b) => (a <= b ? between(`${a}\n${b}`) : turned(between(`${b}\n${a}`)));
    const side = (from, v) => ({ marks: from.marks, hs: diff(from.v, v), lines: lines(from.v) });
    // Something of the lane's that stands in `from` and not in `to`, or that the lane has undone and `to` still holds.
    const news = (from, to) => [...from.marks].some(([key, mark]) => (mark === null ? stands(to.marks.get(key)) : isLive(mark) && !mark.moot && (!to.marks.has(key) || isCut(to.marks.get(key)))));
    const known = new Map();
    const seen = new Map(); // each version the path has had so far -> the marks it had with it last
    const steps = history.filter((c) => writes.get(c)?.has(path));

    /** The path at one commit: its version, and the marks of the lane's work in it. */
    const at = (rev) => {
      const todo = [];
      let c = rev;
      for (; c && graph.has(c) && !known.has(c); [c] = parents(c)) todo.push(c);
      let now = c ? known.get(c) ?? { v: versionIn(c, path), marks: new Map() } : { v: '', marks: new Map() };
      if (!seen.has(now.v)) seen.set(now.v, now.marks);
      for (const c of todo.reverse()) {
        now = after(c, now);
        known.set(c, now);
        seen.set(now.v, now.marks);
      }
      return now;
    };
    /** What the changes of two commits since `from` make together, line by line. Null when they meet. */
    const combine = (ours, theirs, from) => {
      const [base, a, b] = [from ? at(from).v : '', at(ours).v, at(theirs).v];
      return both(lines(base), lines(a), diff(base, a), lines(b), diff(base, b));
    };
    /** What git's own merge of them left the path in. Null when it is not clean, or this git cannot say. */
    const byGit = (ours, theirs) => {
      const tree = merges(`${ours} ${theirs}`);
      return tree && !tree.conflicts.has(path) ? versionIn(tree.tree, path) : null;
    };
    /**
     * What a clean merge of two commits leaves the path in: `v` itself, or a version made up here. Null when there is none.
     * Where git's own merge reads otherwise, it put a change next to a line that only looks like the one it was made beside.
     */
    const cleanly = (ours, theirs, v) => {
      const from = forks(`${ours} ${theirs}`);
      const made = combine(ours, theirs, from);
      if (made && same(made, lines(v))) return v;
      // With no version to start from, a file may be there under another name, which git can tell.
      return made && from && at(from).v ? reader.made(`made ${path} ${ours} ${theirs}`, made) : byGit(ours, theirs);
    };
    /**
     * When the lane last had the path in this version, before its commit `c` put it there again: the marks from then,
     * and whether nothing but the lane's own work went since. An undo of anybody else's is work like any other.
     */
    const before = (c, v) => {
      const { on } = upTo(c);
      const main = on && at(on);
      for (let [p] = parents(c); lanes.has(p); [p] = parents(p)) {
        const then = upTo(p).on;
        if (at(p).v === v) return { marks: at(p).marks, own: main?.v === v || main?.v === (then && at(then).v) };
      }
      return main?.v === v ? { marks: main.marks, own: true } : null;
    };
    /** The marks after the lane itself made `v` of what it had. */
    const wrote = (c, from, v) => {
      const [was, now] = [lines(from.v), lines(v)];
      const marks = new Map([...follow(from.marks, diff(from.v, v), was, now, true), ...workOf(diff(from.v, v), was, now).map((m, i) => /** @type {[string, any]} */ ([`${c} ${i}`, m]))]);
      const back = before(c, v);
      // Back to how the lane had it before, or main where the lane stands: what was lost by then still is.
      return back ? new Map([...marks].map(([key, mark]) => [key, back.marks.get(key) ?? (mark && { ...mark, moot: back.own && !line.has(c) })])) : marks;
    };
    /** The marks on main when a commit that left version `v` brought these. The oldest one says what came. */
    const bring = (one, brought, v) => {
      const marks = /** @type {Map<string, any>} */ (new Map());
      for (const o of brought) for (const [key, mark] of arrive(side(one, v), side(o, v), lines(v))) {
        // Where the lane took out itself what main had lost, nothing is missing any more.
        if (o === brought[0] || (mark ? !o.marks.get(key)?.moot : isCut(marks.get(key)))) marks.set(key, mark);
      }
      return marks;
    };
    const after = (c, one) => {
      const v = writes.get(c)?.get(path) ?? one.v;
      const others = parents(c).slice(1).map(at);
      const mine = lanes.has(c) || extra.some((w) => w.path === path && w.commit === c);
      if (v === one.v && others.every((o) => o.v === v && !o.marks.size)) return one;
      if (mine && (!others.length || !lanes.has(c))) return { v, marks: wrote(c, one, v) };
      if (mine) {
        const [first, second, ...more] = parents(c);
        const clean = more.length ? null : cleanly(first, second, v);
        const to = clean ?? v;
        let marks = one.marks;
        for (const o of others) marks = join({ ...side(one, to), marks }, side(o, to), lines(to), () => clean === null);
        // What the lane made of a clean merge is a change like any other.
        if (clean !== null && clean !== v) return { v, marks: wrote(c, { v: clean, marks }, v) };
        // A line neither side had is the lane's own: how it settled a conflict, or its change under the name main gave the file.
        if (v !== one.v && others.every((o) => o.v !== v)) {
          const fresh = marksOf(diff(one.v, v), lines(one.v), lines(v)).flatMap((m) => m.at).filter((n) => others.every((o) => diff(o.v, v).some(([, , c, d]) => n >= c && n < d)));
          if (fresh.length) marks = new Map([...marks, [`${c} 0`, { ...token(), at: fresh }]]);
        }
        return { v, marks };
      }
      // Somebody else's commit: it brings the lane's work, or it is one more edit.
      let brought = others.filter((o) => news(o, one));
      const joined = brought.length > 0;
      if (!joined && line.has(c) && v !== one.v) {
        const found = squash(c, one, v);
        if (found.marks) return { v, marks: found.marks };
        brought = found.brought;
      }
      const came = !joined || brought.some((o) => o.v === v) || cleanly(parents(c)[0], parents(c)[1], v) === v;
      let marks = came ? bring(one, brought, v) : new Map();
      if (!came || !brought.length) {
        marks = new Map(follow(one.marks, diff(one.v, v), lines(one.v), lines(v)));
        // Main back to a version it had: so is the lane's work in it, and what has come since is gone.
        const back = line.has(c) && v !== one.v && !brought.length && seen.get(v);
        if (back) for (const [key, mark] of marks) if (isLive(mark)) marks.set(key, back.has(key) ? back.get(key) : takenBack(mark));
      }
      if (!came) for (const o of brought) for (const [key, mark] of o.marks) if (!marks.has(key)) marks.set(key, mark && token(true));
      // What was lost on the way here is lost here too.
      for (const o of others) for (const [key, mark] of follow(o.marks, diff(o.v, v), lines(o.v), lines(v))) if (!marks.has(key)) marks.set(key, mark);
      return { v, marks };
    };
    /**
     * What main's commit `c` brought, when it is a squash, a rebase or a cherry-pick, as far as this path goes: the
     * lane's commits it holds and nothing else, or the marks after one that carries somebody else's edit too.
     */
    const squash = (c, one, v) => {
      // Main going back to something of which it already has the rebased copy brings nothing.
      const here = new Set([...one.marks.keys()].map((key) => key.split(' ')[0]));
      const copied = (s, i) => steps.slice(0, i).some((x) => here.has(x) && written.get(x) === written.get(s));
      const fits = steps.filter((s, i) => (behind.get(s) ?? Infinity) > (line.get(c) ?? 0) && !copied(s, i)).map((commit) => ({ commit, o: at(commit) })).filter(({ o }) => news(o, one));
      // Of several with that version the oldest says what came. A rebased copy has marks of its own to add; an undo that
      // only led back to this version came later.
      const like = ({ o }) => fits.map((f) => f.o).filter((x) => x.v === o.v).reverse();
      const [first] = parents(c);
      const is = (made) => made !== null && same(made, lines(v));
      const held = fits.find(({ o }) => o.v === v);
      if (held) return { brought: like(held) };
      // Picked one by one, a commit brings its own change alone.
      const picked = fits.find(({ commit }) => parents(commit).length > 0 && is(combine(first, commit, parents(commit)[0])));
      if (picked) {
        const had = at(parents(picked.commit)[0]).marks;
        return { brought: [{ v: picked.o.v, marks: new Map([...picked.o.marks].filter(([key]) => !had.has(key))) }] };
      }
      // Or it is two steps: what a clean merge gives, and somebody's edit elsewhere in the file, if there is one. Each
      // change of the merge has to be there, line for line, in its place and with nothing more. A version the path
      // had before is somebody going back to it, and a brace or a blank line alone could be anybody's.
      for (const { commit, o } of seen.has(v) ? [] : fits) {
        // In a file that was there it has to have every line of the lane's. This saves asking git.
        if (one.v && ![...o.marks.values()].every((m) => !isLive(m) || m.at.every((n) => linesIn(lines(v)).has(lines(o.v)[n])))) continue;
        if (questions-- < 1) break;
        const merge = cleanly(first, commit, v);
        if (merge === null || !does(diff(one.v, merge), lines(merge), diff(one.v, v), lines(v))) continue;
        if (merge !== v && !diff(one.v, merge).some(([a, b, c, d]) => worded([...lines(one.v).slice(a, b), ...lines(merge).slice(c, d)]).length)) continue;
        const marks = follow(bring(one, like({ o }), merge), diff(merge, v), lines(merge), lines(v));
        if ([...o.marks].every(([key, mark]) => !isLive(mark) || isLive(marks.get(key)))) return { brought: [], marks };
      }
      return { brought: [] };
    };
    return at;
  };

  /** The lane's commits that count for a path, newest first: its own, and what a landing left out of the branch, unless a rebase copied it. */
  const countable = (path, marks = new Map()) => {
    const arrived = new Set([...marks.keys()].map((key) => key.split(' ')[0]));
    const of = new Set(by.get(path));
    const kept = new Set([...of].filter((c) => own.has(c)).map((c) => written.get(c)));
    return history.filter((c) => of.has(c) && (own.has(c) || (!kept.has(written.get(c)) && arrived.has(c))));
  };
  const work = new Map(); // path -> the lane's commits that count
  const paths = [];
  for (const path of all) {
    try {
      // A name that is not UTF-8 cannot be handed back to git from here, so it was not looked up.
      if (path.includes('\ufffd')) throw new Error('not looked up');
      const [theirs, ours] = [versionIn(baseSha, path), versionIn(tip, path)];
      reader.load([...(versions.get(path) ?? []), theirs, ours]);
      const at = follower(path);
      const [main, lane] = [at(baseSha), at(tip)];
      const commits = countable(path, main.marks);
      const counts = new Set(by.has(path) ? commits : extra.map((w) => w.commit));
      if (!counts.size) continue;
      if (by.has(path)) work.set(path, commits);
      const marks = [...new Set([...main.marks.keys(), ...lane.marks.keys()])].filter((key) => counts.has(key.split(' ')[0]));
      const lost = marks.map((key) => main.marks.get(key)).filter((m) => isCut(m) && !m.moot);
      const owed = marks.some((key) => {
        const [here, there] = [main.marks.get(key), lane.marks.get(key)];
        return main.marks.has(key) ? there === null && stands(here) : there && !there.moot;
      });
      const none = !owed && !marks.some((key) => main.marks.has(key));
      paths.push({ path, verdict: none ? 'UNTOUCHED' : owed || lost.some((m) => m.cuts.some((cut) => !cut.text)) ? 'NOT-MERGED' : lost.length ? 'MAIN-MOVED' : 'MERGED', back: theirs !== '' && lost.every((m) => m.gap || !m.cuts.length), beside: !commits.some((c) => writes.get(c)?.get(path) === theirs) });
    } catch {
      if (by.has(path)) { if (!countable(path).length) continue; work.set(path, countable(path)); }
      paths.push({ path, verdict: 'UNMEASURED' });
    }
  }

  // ---- which pass, and what the LAND record leaves out
  const landMerge = commitOf(rec.land?.merge);
  const inLand = new Set(landMerge ? lines(['rev-list', landMerge, ...since]) : []);
  const before = (rec.landed ?? []).slice(0, rec.earlier?.at(-1)?.landed ?? 0).map((l) => commitOf(l.merge)).filter((c) => c !== null);
  const earlier = new Set(before.length ? lines(['rev-list', ...before, ...since]) : []);
  const opened = Date.parse(rec.opened);
  /** Whether the newest pass made it. A rebase keeps the time a commit was written, and so does an amend. */
  const newest = (commit) => {
    if (!rec.earlier?.length) return true;
    if (earlier.has(commit)) return false;
    const times = [made.get(commit) ?? NaN, parseInt(written.get(commit) ?? '', 10) * 1000];
    return times.every((t) => t >= opened) ? true : times[0] < opened ? false : null;
  };
  const still = new Set(paths.filter((p) => p.verdict !== 'UNTOUCHED').map((p) => p.path));
  const touched = [...work].filter(([path, commits]) => still.has(path) || commits.some((c) => inMain.has(c)))
    .map(([path, commits]) => { const by = commits.map(newest); return { path, newest: by.includes(true) ? true : by.includes(null) ? null : false }; });
  const result = { paths, touched, pastLand: landMerge !== null && [...work.values()].some((commits) => commits.some((c) => !inLand.has(c))) };

  if (!rec.base) {
    if (!landMerge) return { ...result, why: contained ? 'the branch is contained in main and no base was recorded at OPEN, so which paths it changed could not be measured' : null };
    // Work made after that merge and already on main has nothing to tell it from a neighbour's.
    return { ...result, why: contained && !inside(tip, landMerge) ? 'the branch moved on along main after the merge the LAND record names, and no base was recorded at OPEN, so which of those commits are its own could not be measured' : null };
  }
  // A reflog that does not reach back to where the lane was cut has lost entries, and an entry on main's
  // line that says neither "made here" nor "main was brought in" could be either. LAND records stand in for
  // it when the last one names this tip and there is one for every pass.
  const oldest = reflog.at(-1)?.commit;
  const whole = oldest !== undefined && inside(oldest, rec.base);
  const recorded = landMerge && rec.land.tip === tip && (whole || rec.landed.length > (rec.earlier ?? []).length);
  // A move the lane has since taken back, by resetting to a commit from before it, is not one it still holds.
  const lost = [...unexplained].some(([c, after]) => !seen.has(c) && !brought.has(c) && after.every((r) => inside(c, r)));
  if (shared.size && !recorded && (!whole || lost)) {
    return { ...result, why: `part of ${rec.branch} is on main, and ${whole ? 'its reflog does not say how it got there' : 'its reflog does not reach back to OPEN'} and ${whole ? 'no LAND record names this tip' : 'the LAND records do not account for every pass'}, so which of those commits are the lane's could not be measured${whole ? `. A fast-forward to a commit id or to FETCH_HEAD reads like this: put the branch back on the lane's own last commit, bring main in by name with git merge ${BASE}, and close again` : ''}` };
  }
  return { ...result, why: null };
}

/**
 * What a lane's passes declared between them, which is what the work of the earlier ones is held to: a later
 * pass that declares other files, or none, does not make them a breach or excuse them.
 */
function declaredBy(rec) {
  const passes = [...(rec.earlier ?? []), rec];
  return { declared: [...new Set(passes.flatMap((p) => p.scope ?? []))], declaredNone: passes.every((p) => p.declaredNone) };
}

/**
 * What the lane's own worktree holds that no commit does: every tracked change, and an untracked
 * file when it sits inside a scope the lane declared. A lane that declared nothing is not held to
 * untracked files, because a build's leftovers look the same. The router's own copy of `.env.local`
 * and an install are never the lane's work. null when git could not say.
 */
function uncommittedPaths(dir, scope) {
  const out = gitRaw(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=untracked']);
  if (out === null) return null;
  const real = scope.filter((s) => s !== '.');
  return out.split('\0').filter(Boolean).filter((e) => {
    if (!e.startsWith('??')) return true;
    const p = e.slice(3);
    if (p.split('/').some((part) => part === 'node_modules' || part === '.env.local')) return false;
    return real.length > 0 && scopeCompliance([p], real).value === 'yes';
  }).map((e) => e.slice(3));
}

// ── GATE: merged ──────────────────────────────────────────────────────────────────────────────
//
// CONTENT, NOT ANCESTRY. `git branch --merged` answers a question about graph shape, and the graph
// can say merged while a later commit on main has reverted or overwritten the lane's bytes. So
// the lane's work on every path is followed from the commit that brought it to main up to main's head.
//
// THE GRAPH IS NOT ASKED EVEN WHEN IT LOOKS OBVIOUS. Once a branch is merged its merge base is its own
// tip and the diff is empty. That used to read "its content landed", so a lane reverted on main a
// minute later graded yes, and so did a branch with no commit on it. Now what the lane owes
// is worked out from its own commits (the rule above laneChanges). No way to tell whose the changes are, or no
// change of its own, is a skip; a lane that declared Touches: none owes no change.
//
// `tip` and `baseSha` are commits, resolved once from refs/heads and refs/remotes by the caller, so a
// tag spelled like the branch cannot stand in for it.
function gateMerged({ repoDir, gitRepo, rec, tip, BASE, baseSha, fetched, worktree }) {
  /** @returns {{value:string, note:string, base:string|null, own?:any, left?:string[]|null}} */
  const skip = (why, base = null) => ({ value: 'skip', note: `SKIP: ${why}. Nothing was measured, and a skip is not a pass.`, base });
  if (!gitRepo) {
    if (!isBranchless(rec.branch)) return skip(`this lane recorded the branch ${rec.branch} and ${rec.repo} is not a git repository on this disk`);
    if (!fs.existsSync(repoDir)) return skip(`${rec.repo} is not on this disk`);
    return { value: 'n/a', note: `this lane has no branch: it ran in place, and ${rec.repo} is not a git repository, so there is nothing to merge. Recorded as N/A, not as a pass.`, base: null };
  }
  if (isBranchless(rec.branch)) return skip(`${rec.repo} is a git repository and this lane recorded no branch, so there is nothing to compare with ${BASE}`);
  if (!tip) return skip(`${rec.repo} has no branch ${rec.branch}`);
  const base = baseSha ? git(repoDir, ['merge-base', baseSha, tip]) : null;
  if (!base) return skip(`could not compute merge-base(${BASE}, ${rec.branch}); ${BASE} may not be fetched`);

  const own = laneChanges({ repoDir, rec, tip, base, BASE, baseSha });
  const paths = own.paths;
  const total = paths.length;
  const having = (verdict) => paths.filter((p) => p.verdict === verdict).map((p) => p.path);
  const unread = having('UNMEASURED');
  const g = gradeMerge(paths);
  const left = worktree ? uncommittedPaths(worktree, declaredBy(rec).declared) : [];
  const measured = { base, own, left };
  if (left?.length) {
    return { ...measured, value: 'no', note: `${left.length} path(s) in the lane's worktree are on no commit, so they cannot be on ${BASE}: ${left.slice(0, 8).join(', ')}${left.length > 8 ? ` (+${left.length - 8} more)` : ''}. Commit them, restore them, or ignore them if a build wrote them${g.merged === 'no' ? `. Also, ${mergeNote(g, paths, BASE)}` : ''}` };
  }
  if (g.merged === 'no') return { ...measured, value: 'no', note: mergeNote(g, paths, BASE) };
  const skipped = (why) => ({ ...measured, ...skip(why, base) });
  if (own.why) return skipped(own.why);
  if (unread.length) return skipped(`${unread.length} of ${total} touched path(s) could not be read from git: ${unread.slice(0, 8).join(', ')}`);
  if (left === null) return skipped("git could not say whether the lane's worktree holds uncommitted work");
  // Finished work can sit on a detached HEAD, or on a second branch checked out in the lane's worktree.
  const stray = worktree ? git(worktree, ['rev-list', 'HEAD', `^${tip}`, `^${baseSha}`]) : '';
  if (stray !== '') return skipped(stray === null ? "git could not read the commit the lane's worktree is on" : `the lane's worktree is on ${stray.split('\n')[0].slice(0, 8)}, which holds ${stray.split('\n').length} commit(s) that are on neither ${rec.branch} nor ${BASE}, so they were not compared. Put them on ${rec.branch}, or move the worktree back to it`);
  if (!fetched) return skipped(`origin could not be fetched, so ${BASE} is only what this checkout last saw`);
  if (paths.every((p) => p.verdict === 'UNTOUCHED')) {
    return declaredBy(rec).declaredNone
      ? { ...measured, value: 'yes', note: 'this lane declared Touches: none and its branch changes no file, so there is nothing to land' }
      : skipped('this branch changes no file of its own, so nothing of it could be looked for on main');
  }
  return { ...measured, value: 'yes', note: mergeNote(g, paths, BASE) };
}

/** The merged gate's sentence. Named paths, never a bare verdict: "no" has to say which files. */
function mergeNote(g, paths, BASE) {
  const total = paths.length;
  const beside = paths.filter((p) => p.beside).map((p) => p.path);
  if (g.merged === 'yes') return `all ${total} touched path(s) are ${beside.length ? `on ${BASE}, ${beside.length} of them with somebody else's edit beside the lane's: ${beside.slice(0, 8).join(', ')}${beside.length > 8 ? ` (+${beside.length - 8} more)` : ''}` : `byte-identical on ${BASE}`}`;
  const unmerged = (g.unmerged ?? []).map((p) => p.path);
  const [back, moved] = [true, false].map((is) => (g.moved ?? []).filter((p) => !!p.back === is).map((p) => p.path));
  const more = unmerged.length - 8;
  const lead = unmerged.length
    ? `${unmerged.length} of ${total} touched path(s) are NOT on ${BASE}: ${unmerged.slice(0, 8).join(', ')}${more > 0 ? ` (+${more} more)` : ''}`
    : `all ${total} touched path(s) reached ${BASE}`;
  return lead
    + (moved.length ? `. ${moved.length} path(s) MOVED on ${BASE} after this branch touched them, which is a separate hazard — somebody else edited them: ${moved.slice(0, 4).join(', ')}` : '')
    + (back.length ? `. ${back.length} path(s) on ${BASE} have a line in them again that the lane removed: ${back.slice(0, 4).join(', ')}` : '');
}

// ── GATE: green ───────────────────────────────────────────────────────────────────────────────
//
// A TARGET WITH NO BUILD CANNOT BE BUILT, and calling that a skip is the "gate that structurally
// cannot pass" defect: it trains everyone to ignore the column. `n/a` is a pass and means there
// was nothing to measure; `skip` is not a pass and means something went unmeasured.
//
// THE TEST IS A `build` SCRIPT, NOT A package.json. Plenty of repos have the second and not the
// first.
//
// A GREEN BUILD ONLY COUNTS ON A FRESH BASE (GREEN1, 2026-09-14). Before anything runs, the branch
// must contain the base's head, its own landing merge excused (freshBaseFromRevList in
// lib/close.mjs). A stale base grades no with the missing commits named and the build is not run: a
// build of one half proves nothing about the union. An unmeasured base is a skip.
//
// THE RUN IS BOUNDED (lib/build.mjs): no shell (npm runs as node on npm-cli.js, so Windows builds
// too), a time limit that kills the process group on POSIX and the process tree on Windows, and only
// the last 64 KB of output kept. A timeout or a signal is no; npm that cannot be resolved is skip.
//
// WHICH BUILD RAN IS ON THE LINE (BUILDCMD1, 2026-09-15). A repo whose policy row declares a `build`
// command gets that command instead of npm, under the same limits, and the gate's own sentence names
// what it ran: `cargo build --release (/usr/bin/cargo, declared in the policy file) ...` rather than
// `npm run build`. No new gate and no new record column — a reader of a close can just tell the two
// apart without opening the policy file. A declared command not on PATH is a skip naming it, and npm
// is never a fallback for it: falling back would report a pass for a build nobody asked for.
//
// THE CHECKOUT HAS TO HOLD THE BRANCH. A worktree left on some other commit was built in the branch's
// place and its pass was recorded as the lane's. That is a skip.
/** The scripts a package.json declares, or null when it does not parse. npm drops a byte-order mark first. */
function ownScripts(text) {
  try { return { ...JSON.parse(String(text).replace(/^\uFEFF/, '')).scripts }; } catch { return null; }
}

async function gateGreen({ checkoutDir, run, repoDir, gitRepo, rec, rp, tip, BASE, baseSha }) {
  if (gitRepo && !isBranchless(rec.branch)) {
    const there = fs.existsSync(checkoutDir);
    const head = there && git(checkoutDir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (!tip || !head || git(repoDir, ['merge-base', '--is-ancestor', tip, head]) === null) {
      // A branch with nothing to build has nothing left unbuilt, wherever its worktree went. The branch's
      // own package.json is asked, not the one in the checkout.
      const listed = tip && !rp?.build ? git(repoDir, ['ls-tree', '--full-tree', tip, '--', 'package.json']) : null;
      const scripts = listed ? ownScripts(git(repoDir, ['show', `${tip}:package.json`])) : null;
      if (listed === '' || (scripts && !scripts.build))
        return { value: 'n/a', note: `the branch ${rec.branch} has no \`build\` script, so there is no build to run. Recorded as N/A, not as a skip: nothing was left unmeasured.`, tail: '', label: undefined };
      if (!there) return { value: 'skip', note: `SKIP: ${checkoutDir} does not exist, so whether it builds was not measured. Restore the lane's worktree and close again. A skip is not a pass.`, tail: '', label: undefined };
      return { value: 'skip', note: `SKIP: the checkout ${checkoutDir} is on ${head ? head.slice(0, 8) : 'no commit git can read'}, which does not contain the branch ${rec.branch}${tip ? ` at ${tip.slice(0, 8)}` : ''}, so building it would not build this lane. The build was not run. A skip is not a pass.`, tail: '', label: undefined };
    }
  }
  let pkg = null;
  // npm drops a byte-order mark before it parses, so a file that starts with one is a file it builds.
  try { pkg = JSON.parse(fs.readFileSync(path.join(checkoutDir, 'package.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { pkg = null; }
  const plan = buildPlan({ checkout: checkoutDir, pkg, nodeModules: fs.existsSync(path.join(checkoutDir, 'node_modules')), build: rp?.build ?? null, env: process.env });
  const label = plan.label;
  // NOT IN THE CHECKOUT IS NOT "NOT IN THE BRANCH". A package.json deleted from the worktree, or turned
  // into a directory or a link to nothing, looks to the plan like a repository that never had one.
  if (plan.verdict === 'n/a' && !pkg && gitRepo) {
    const [dir, ref] = isBranchless(rec.branch) || !tip ? [checkoutDir, 'HEAD'] : [repoDir, tip];
    if (git(dir, ['cat-file', '-e', `${ref}:package.json`]) !== null)
      return { value: 'skip', note: `SKIP: git tracks a package.json at ${ref.slice(0, 8)}, and ${checkoutDir} has no such file to read, so whether it builds was not measured. Restore the file and close again. A skip is not a pass.`, tail: '', label };
  }
  if (plan.verdict === 'n/a') return { value: plan.verdict, note: plan.why, tail: '', label };

  let baseNote = '';
  if (gitRepo && !isBranchless(rec.branch)) {
    const landMerge = rec.land?.merge ? git(repoDir, ['rev-parse', '--verify', '--quiet', `${rec.land.merge}^{commit}`]) : null;
    const base = freshBaseFromRevList({
      listed: git(repoDir, ['rev-list', '--parents', `${tip}..${baseSha}`]),
      land: rec.land ? { tip: rec.land.tip, merge: landMerge ?? rec.land.merge } : null,
      isInBranch: (sha) => git(repoDir, ['merge-base', '--is-ancestor', sha, tip]) !== null,
      base: BASE,
    });
    if (base.fresh === null) return { value: 'skip', note: `SKIP: ${base.why}. The build was not run. A skip is not a pass.`, tail: '', label };
    if (!base.fresh) return { value: 'no', note: `fresh base: ${base.why} The build was not run.`, tail: '', label };
    baseNote = `; fresh base: ${base.why}`;
  }

  if (plan.verdict) return { value: plan.verdict, note: plan.why, tail: '', label };
  if (!run)
    return { value: 'skip', note: `SKIP: --no-build was passed, so \`${label}\` was not run. A skip is not a pass.`, tail: '', label };
  const r = await runBuild(plan);
  return { value: r.verdict, note: `${r.why}${baseNote}`, tail: r.tail, label };
}

// ── GATE: live ────────────────────────────────────────────────────────────────────────────────
//
// THE DIFFERENTIATED ONE. Everything above measures the repository; this measures the thing a
// person opens. See lib/liveness.mjs and docs/LIVENESS.md.
//
// THE VERIFY COLUMN IS AUTHORITATIVE (VERIFY1, 2026-09-14). The close runs the proof the repo's
// `verify` column names, and only that one:
//   sha:<path>:<jsonField>      probeShaEcho against the lane's commit, graded by liveShaVerdict with
//                               git ancestry, so a later deploy on top still passes
//   header:<path>:<headerName>  probeHeaderEcho, the same containment read from one header
//   string                      probeLiveness on the liveness row, as before; best-effort evidence
//   script:<name>               `npm run <name>` in the lane checkout, graded by its exit code
//   none                        n/a, nothing probed
// Before this the driver ignored the column and always ran the string probe, so a repo whose policy
// named the strong form got the weak one.
//
// NO SILENT DOWNGRADE. When the sha or header probe cannot reach its endpoint, or the endpoint
// answers anything but a commit, the gate records that probe's own skip or no with the reason. It
// never falls back to the string probe: a fallback would turn "the strong proof failed" into "a weak
// proof passed", which is the exact confusion the column exists to prevent.
//
// `gradeGates` treats `skip` as a failure, which is the point: an unmeasured deployment cannot
// grade DONE.
async function gateLive({ rp, rec, tip, pastLand, repoDir, gitRepo, checkoutDir, proofOverride }) {
  const verify = rp.verify ?? { kind: 'none' };
  const label = verifyFormLabel(verify);
  const out = (v, extra = '') => ({ value: v.value === LIVE_SKIPPED ? 'skip' : v.value, note: `${label}: ${v.why}${extra}` });
  const ignoredProof = proofOverride && verify.kind !== 'string'
    ? ` --proof was given and was not used: it replaces the string form's expect string, and this repo's policy names the ${verify.kind} form.`
    : '';

  if (verify.kind === 'none') {
    return { value: 'n/a', note: `${label}: the policy names no proof for ${rp.repo}, so nothing was probed. Recorded as N/A, not as a pass of a probe.${ignoredProof}` };
  }

  if (verify.kind === 'string') {
    const config = rp.liveness ? { ...rp.liveness, expect: proofOverride ?? rp.liveness.expect } : null;
    return out(await probeLiveness({ config, repo: rp.repo }));
  }

  if (verify.kind === 'script') {
    const pkgPath = path.join(checkoutDir, 'package.json');
    const scripts = ownScripts(safeRead(pkgPath)) ?? {};
    const declared = Object.hasOwn(scripts, verify.name) && Boolean(scripts[verify.name]); // own, or script:toString is always there
    if (!declared) return out(scriptProofVerdict({ name: verify.name, declared, code: null, checkout: checkoutDir }), ignoredProof);
    // npm resolved the build gate's way (lib/build.mjs resolveNpm): node on npm-cli.js, no shell, so
    // it also runs on Windows, where the bare name is npm.cmd and will not start without a shell.
    const npm = resolveNpm({ env: process.env });
    if (!npm.command) {
      return out(scriptProofVerdict({ name: verify.name, declared, code: null, error: `npm not found without a shell; tried ${npm.tried.join('; ')}`, checkout: checkoutDir }), ignoredProof);
    }
    const r = spawnSync(npm.command, [...npm.args, 'run', verify.name], { cwd: checkoutDir, encoding: 'utf8', timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024, shell: false, windowsHide: true });
    return out(scriptProofVerdict({
      name: verify.name,
      declared,
      code: r.status,
      signal: r.signal,
      error: r.error ? String(r.error.message ?? r.error) : null,
      tail: `${r.stdout ?? ''}\n${r.stderr ?? ''}`,
      checkout: checkoutDir,
    }), ignoredProof);
  }

  // sha and header: a commit echo compared against the lane's commit by containment.
  // A placeholder in the ledger (a dash) resolves to nothing, like any other unknown revision.
  const resolve = (rev) => (gitRepo && rev ? git(repoDir, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]) : null);
  // Work done after the recorded landing, in this pass or a resumed one, is not in that merge.
  const lc = laneCommitFor({
    landMerge: pastLand ? null : resolve(rec.land?.merge),
    branchTip: tip,
  });
  const sha = lc.sha ?? '';
  const ancestry = (served) => {
    const s = String(served ?? '').trim();
    if (!/^[0-9a-f]{7,40}$/i.test(s)) return { isAncestor: false, servedKnown: null };
    const known = resolve(s);
    if (!known) return { isAncestor: false, servedKnown: false };
    return { isAncestor: git(repoDir, ['merge-base', '--is-ancestor', sha, known]) !== null, servedKnown: true };
  };
  const config = {
    url: rp.url,
    verify,
    auth: rp.liveness?.auth ?? null,
    timeoutMs: rp.liveness?.timeoutMs ?? 10000,
  };
  const against = lc.sha ? ` Compared against ${lc.source}, ${lc.sha.slice(0, 8)}.` : ` There was nothing to compare against: ${lc.source}.`;
  const v = verify.kind === 'sha'
    ? await probeShaEcho({ config, sha, repo: rp.repo, verdict: liveShaVerdict, ancestry })
    : verify.kind === 'header'
      ? await probeHeaderEcho({ config, sha, repo: rp.repo, ancestry })
      : { value: LIVE_SKIPPED, why: `SKIPPED: the verify form "${verify.kind}" has no probe in this driver. Nothing was measured, and a skip is not a pass.` };
  return out(v, `${against}${ignoredProof}`);
}

async function main() {
  const args = process.argv.slice(2);
  const usage = 'usage: pandoras-router close <lane> [--apply] [--no-build] [--proof "<string>"]';
  // --proof's value is taken out first, so it is never read as the lane id or as another flag. A
  // --proof with no string is refused: dropping it would measure the policy's string and not say so.
  let proofOverride = null;
  const at = args.findIndex((a) => a === '--proof' || a.startsWith('--proof='));
  if (at >= 0) {
    const value = args[at] === '--proof' ? args[at + 1] : '';
    if (!value?.trim() || value.startsWith('--')) {
      console.error(`REFUSED: --proof needs the string to look for, as its own argument right after it.\n${usage}`);
      process.exit(2);
    }
    proofOverride = value;
    args.splice(at, 2);
  }
  const lane = args.find((a) => !a.startsWith('--'));
  if (!lane) {
    console.error(usage);
    process.exit(2);
  }
  const apply = has(args, '--apply');
  const noBuild = has(args, '--no-build');

  const lanes = readLanes(ROOT);
  const rec = lanes.find((l) => l.lane === lane);
  if (!rec) {
    console.error(`REFUSED: no record for lane "${lane}" in _handoffs/_lanes/LANES.md. A lane id is matched exactly, never fuzzily — this close will not guess which lane you meant.`);
    process.exit(2);
  }

  const policy = loadPolicy(ROOT);
  const rp = repoPolicy(policy, rec.repo);
  if (!rp) {
    console.error(`REFUSED: "${rec.repo}" has no row in the repos table of _handoffs/_lanes/POLICY.md, so its deploy style and verification method are unknown. The close does not guess either one.`);
    process.exit(2);
  }

  const repoDir = repoDirFor(ROOT, rec.repo);
  const gitRepo = isRepo(repoDir);
  const commitAt = (ref) => (gitRepo ? git(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) : null);
  // A repo with an origin is measured against origin/main and nothing else. When that ref is missing or
  // could not be refreshed the merged gate says so; a local main nobody pushed never answers for it.
  // When the whole fetch fails, main alone is asked for, twice: another branch's ref can be impossible to
  // store without main being any less readable, and two closes on one repo can refuse each other the lock.
  const hasRemote = gitRepo && git(repoDir, ['config', '--get', 'remote.origin.url']) !== null;
  const fetchMain = () => git(repoDir, ['fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main']) !== null;
  const fetched = !hasRemote || git(repoDir, ['fetch', '-q', 'origin']) !== null || fetchMain() || fetchMain();
  const hasOrigin = hasRemote || commitAt('refs/remotes/origin/main') !== null;
  const BASE = hasOrigin ? 'origin/main' : 'main';
  const baseSha = commitAt(hasOrigin ? 'refs/remotes/origin/main' : 'refs/heads/main');
  const tip = isBranchless(rec.branch) ? null : commitAt(`refs/heads/${rec.branch}`);
  const worktree = rec.worktree && rec.worktree !== '-' ? path.resolve(ROOT, rec.worktree) : null;
  const checkoutDir = worktree ?? repoDir;

  // ---- merged
  const laneTree = worktree && fs.existsSync(worktree) ? worktree : null;
  const merged = gateMerged({ repoDir, gitRepo, rec, tip, BASE, baseSha, fetched, worktree: laneTree });

  // ---- green
  const green = await gateGreen({ checkoutDir, run: !noBuild, repoDir, gitRepo, rec, rp, tip, BASE, baseSha });
  // What the build changed here is on no commit, and the next close will say so. Said now, by the run
  // that did it, because `close` and then `close --apply` is the ordinary order.
  const buildLeft = laneTree && merged.left ? (uncommittedPaths(laneTree, declaredBy(rec).declared) ?? []).filter((p) => !merged.left.includes(p)) : [];

  // ---- live
  const live = await gateLive({ rp, rec, tip, pastLand: merged.own?.pastLand ?? false, repoDir, gitRepo, checkoutDir, proofOverride });

  // ---- in-scope
  //
  // The allocator proved two lanes' DECLARED scopes disjoint before letting them share a repo.
  // That proof is worth nothing if a lane can then edit outside its declaration.
  // WHICH COMMITS: the lane's own, by the rule above laneChanges. A plain diff from the base recorded
  // at OPEN would name a neighbour's files (scopeDiffPlan in lib/close.mjs, which also words the reading printed here).
  //
  // WHICH GRADE: inScopeVerdict in lib/close.mjs, where a Touches: none lane that committed files
  // grades no with the paths named rather than n/a.
  let inScope = { value: 'n/a', note: 'this lane declared no file scope, so it held the repo alone and there is nothing to breach.' };
  const { declared, declaredNone } = declaredBy(rec);
  if (gitRepo && !isBranchless(rec.branch) && (declared.length || declaredNone)) {
    const plan = scopeDiffPlan({
      recordedBase: rec.base ?? null,
      mergeBase: merged.base,
      branchTip: tip,
    });
    // The same changes the merged gate compared, so the two gates can never disagree about whose they are.
    const own = merged.own;
    const why = own ? own.why : plan.note;
    // The newest pass of a resumed lane is held to what it declared itself. What the passes declared between
    // them covers only the work of the ones before it.
    const by = (...newest) => (own?.touched ?? []).filter((t) => newest.includes(t.newest)).map((t) => t.path);
    const mine = inScopeVerdict({ touched: by(true), scope: rec.scope, declaredNone: rec.declaredNone });
    const older = inScopeVerdict({ touched: by(false, null), scope: declared, declaredNone });
    const parts = [...(by(true).length ? [mine] : []), ...(by(false, null).length || !by(true).length ? [older] : [])];
    const unsure = inScopeVerdict({ touched: by(null), scope: rec.scope, declaredNone: rec.declaredNone }).breaches;
    const worst = parts.some((p) => p.value === 'no') ? parts.filter((p) => p.value === 'no') : parts;
    const v = worst[0].value !== 'no' && unsure.length
      ? { value: 'skip', note: `SKIP: git does not say which pass of this lane changed ${unsure.slice(0, 8).join(', ')}${unsure.length > 8 ? ` (+${unsure.length - 8} more)` : ''}, and the newest one did not declare it. A skip is not a pass.` }
      : { value: worst.find((p) => p.value !== 'n/a')?.value ?? 'n/a', note: worst.map((p) => p.note.replace(/\.$/, '')).join('. For the earlier passes: ') };
    const from = own && !why && plan.from === tip ? 'measured from the merge the LAND record names' : plan.note;
    // Nothing found outside the scope is a kept promise only when everything was read.
    inScope = v.value === 'yes' && why
      ? { value: 'skip', note: `SKIP: what this lane touched could not be measured: ${why}. A skip is not a pass.` }
      : { value: v.value, note: `${v.note} (${from})` };
  }

  // ---- renamed
  const vocab = loadPrefixes(ROOT);
  const key = laneKey(rec.lane);
  const bridgeFiles = fs.existsSync(BRIDGE) ? fs.readdirSync(BRIDGE).filter((f) => f.endsWith('.md')) : [];
  const laneBriefs = bridgeFiles.filter((f) => briefMatchesLaneOrKey(f, rec.lane, key));
  const liveBriefs = laneBriefs.filter((f) => classify(f, vocab).state === 'live');
  const renamed = liveBriefs.length
    ? { value: 'no', note: `the brief still carries no closed prefix, so the next dispatch will fire it again: ${liveBriefs.join(', ')}` }
    : { value: 'yes', note: laneBriefs.length ? `every brief for this lane carries a closed prefix (${laneBriefs.join(', ')})` : 'no brief for this lane is on the bridge' };

  // ---- the report, and the two gates that read it
  //
  // Under any of its lifecycle names: a lane that did not finish files its report as partial- or
  // blocked-, and looking for the recorded done- name alone read that as "no report yet".
  const recordedName = rec.report && rec.report !== '-' ? rec.report : null;
  const reportName = reportOnBridge(BRIDGE, rec.report).name ?? recordedName;
  const reportPath = reportName ? path.join(BRIDGE, reportName) : null;
  let reportText = null;
  if (reportPath && fs.existsSync(reportPath)) reportText = fs.readFileSync(reportPath, 'utf8');

  const parsedFindings = reportText === null ? null : parseFindingLines(reportText);
  const findings = findingsGateVerdict(parsedFindings);

  // The brief, never the lane's own report or a side file that happens to carry the lane id: a
  // `Side-file: allowed` line counts only where the brief's author wrote it.
  const stem = (f) => f.replace(/^(done|partial|blocked|parked)-/, '');
  const isReport = (f) => recordedName !== null && stem(f) === stem(recordedName);
  let briefText = null;
  for (const f of laneBriefs.filter((b) => !isReport(b) && !SIDE_FILE_RE.test(b))) {
    try { briefText = fs.readFileSync(path.join(BRIDGE, f), 'utf8'); break; } catch { /* next */ }
  }
  const sideFiles = bridgeFiles
    .filter((f) => SIDE_FILE_RE.test(f))
    .map((f) => ({
      name: f,
      mtimeIso: new Date(fs.statSync(path.join(BRIDGE, f)).mtimeMs).toISOString(),
      body: safeRead(path.join(BRIDGE, f)),
    }));
  const noSideFiles = noSideFilesVerdict({
    files: sideFiles,
    // The window is [the lane's OPEN stamp, now). No stamp, or one that is not a date, means no
    // window, and the gate says so.
    window: { start: Number.isNaN(Date.parse(rec.opened)) ? null : rec.opened, end: new Date().toISOString() },
    allowed: sideFileAllowed(briefText ?? ''),
    laneId: rec.lane,
    briefTitle: extractBriefTitle(briefText ?? ''),
    doneFileText: reportText,
  });

  // ---- the grade
  const graded = gradeGates({
    merged: merged.value,
    green: green.value,
    live: live.value,
    renamed: renamed.value,
    reportFree: 'n/a',
    inScope: inScope.value,
    findings: findings.value,
    noSideFiles: noSideFiles.value,
    reportStatusWord: statusWordOf(reportText),
  });

  // ---- may the close proceed, given what the report itself says
  //
  // Asked whenever the lane's report is on the bridge, whatever the gates graded, the same as the
  // private workspace close: a report with no STATUS word, a DONE with no Evidence line, or a DONE
  // beside an unanswered honesty flag stops the close before anything is written, dry run included.
  // No report yet is the normal order and refuses nothing. See closeReportRefusal in lib/close.mjs
  // for the defect this replaces (DRIVER1, 2026-09-14): the call used to omit the flag saying a
  // report was present, so none of the three could fire.
  const refusal = closeReportRefusal({ file: reportName ?? '<report>', text: reportText });
  if (refusal.note) console.log(`  ${refusal.note}`);

  // ---- print
  const rows = [
    ['merged', merged.value, merged.note],
    ['green', green.value, green.note],
    ['live', live.value, live.note],
    ['renamed', renamed.value, renamed.note],
    ['in-scope', inScope.value, inScope.note],
    ['findings', findings.value, findings.note],
    ['no-side-files', noSideFiles.value, noSideFiles.note],
  ];
  console.log(`close ${rec.lane} (${rec.repo})${apply ? '' : ' — MEASURE ONLY, nothing written'}`);
  for (const [name, value, note] of rows) console.log(`  ${name.padEnd(14)} ${String(value).padEnd(8)} ${note}`);
  if (green.value === 'no' && green.tail) {
    console.log(`  build output, the last ${Buffer.byteLength(green.tail)} bytes ${green.label ?? 'npm run build'} printed:`);
    for (const l of green.tail.replace(/\n$/, '').split('\n')) console.log(`    | ${l}`);
  }

  if (buildLeft.length) {
    const quoted = (list) => list.map((p) => JSON.stringify(p)).join(' ');
    const tracked = buildLeft.filter((p) => git(laneTree, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', p]) !== null);
    const added = buildLeft.filter((p) => !tracked.includes(p));
    console.log(`  build left     ${buildLeft.length} path(s) that ${green.label ?? 'the build'} wrote are on no commit, and the next close will grade merged=no over them: ${buildLeft.slice(0, 8).join(', ')}${buildLeft.length > 8 ? ` (+${buildLeft.length - 8} more)` : ''}`);
    if (tracked.length) console.log(`                 restore: git -C ${JSON.stringify(laneTree)} checkout -- ${quoted(tracked)}`);
    if (added.length) console.log(`                 delete or ignore: ${quoted(added)}`);
  }

  const kind = classifyPartialKind({ failed: graded.failed, reportStatusWord: statusWordOf(reportText) }).kind;
  console.log(`  STATUS         ${partialStatusLabel(graded.status, kind)}`);
  if (graded.reason) console.log(`  reason         ${graded.reason}`);

  if (findings.rows?.length) {
    for (const l of ownerDecisionLines({ rows: findings.rows, report: reportName ?? '<report>' })) console.log(l);
  }

  if (!refusal.ok) {
    console.log(`  ${refusal.why}`);
    process.exit(1);
  }

  const landed = merged.value === 'yes' || merged.value === 'n/a' ? rec.lane : null;
  if (!apply) {
    console.log('  Nothing was written. Re-run with --apply to rename the brief and record the CLOSE.');
    printReportedUnlandedCarryForward(landed);
    return;
  }

  // ---- apply
  const renamePlan = renameOnCloseVerdict({
    failed: graded.failed,
    liveBrief: liveBriefs[0] ?? null,
    apply: true,
    reportOnBridge: Boolean(reportText),
  });

  // ---- the brief, the CLOSE row and the claim release: ONE locked section (CONC1, 2026-09-14)
  //
  // Measuring can take a fifteen-minute build, and the ledger read at the top of this run is that old
  // by now. So the lane's record is re-read under the lock first: if another close recorded a CLOSE
  // for this lane while this one was measuring, this one writes nothing rather than stacking a second
  // verdict on top of a record it never read, and leaves the brief where it is. Then the CLOSE row and the release of the lane's claim
  // land together, so no open can read a closed lane still holding its claim, or a released claim on a
  // lane with no CLOSE.
  const written = withLock(ROOT, () => {
    const now = readLanes(ROOT).find((l) => l.lane === rec.lane);
    if (!now || now.closed !== rec.closed) {
      return { refused: `REFUSED: lane ${rec.lane} was closed by another run while this one was measuring (its record now reads ${now?.status ?? 'missing'}, closed ${now?.closed ?? '-'}). Nothing was recorded and no claim was released. Re-run the close to measure against the record as it stands.` };
    }
    // The brief first: a rename that fails stops the close before anything is recorded. A name already
    // on the bridge is another pass's brief, and a rename would silently replace it.
    if (renamePlan.ok && renamePlan.to) {
      if (fs.existsSync(path.join(BRIDGE, renamePlan.to))) {
        console.log(`  rename         NOT renamed: ${renamePlan.to} is already on the bridge and would be overwritten. Move one of the two aside; until then the next dispatch will fire ${liveBriefs[0]} again`);
      } else {
        fs.renameSync(path.join(BRIDGE, liveBriefs[0]), path.join(BRIDGE, renamePlan.to));
        console.log(`  renamed        ${liveBriefs[0]} -> ${renamePlan.to}`);
      }
    } else if (renamePlan.why) {
      console.log(`  rename         ${renamePlan.why}`);
    }
    recordClose(ROOT, {
      lane: rec.lane,
      status: graded.status,
      merged: merged.value,
      green: green.value,
      live: live.value,
      renamed: renamed.value,
      reportFree: 'n/a',
      stamp: new Date().toISOString(),
      reason: graded.reason ?? '',
      ownerWay: '-',
      inScope: inScope.value,
      roadmap: '-',
      kind: kind ?? '-',
      findings: findings.value,
      sideFiles: noSideFiles.value,
    });
    // The claim is keyed on the session the OPEN row recorded, the same join key lane-open wrote it
    // under. Released as commented history, never deleted; see releaseRewrite in lib/claims.mjs.
    const released = rec.session && rec.session !== '?' ? releaseClaim(ROOT, rec.session) : [];
    return { released };
  });
  if (written.refused) {
    console.error(`  ${written.refused}`);
    process.exit(1);
  }
  console.log('  recorded       a CLOSE row in _handoffs/_lanes/LANES.md');
  if (written.released.length) {
    for (const l of written.released) console.log(`  released       the claim ${l}`);
  } else {
    console.log(`  claim          no active claim line carried ${rec.session || '(no session)'}, so there was nothing to release`);
  }
  printReportedUnlandedCarryForward(landed);
}

// ---------------------------------------------------------------- the close carries REPORTED-
// UNLANDED lanes to whoever picks up next (UNLANDED2, 2026-09-15)
//
// A close is the one moment a dispatcher is guaranteed to be reading this terminal; printing the
// WHOLE board's outstanding land commands here means the next pickup does not need to remember to
// go look for them. Scans every OPEN lane, not just the one closing — this lane finishing today
// must not bury a different lane's stuck report from tomorrow's pickup.
//
// The lane being closed was just measured, so its own answer is used. For every other lane,
// `branchLanded: false` is the same read-only best-effort default `laneBranchLanded` falls back to
// when it cannot read a repo (full reasoning in lane-alloc.mjs): a false positive here only carries
// an extra `land` command forward — `lane-land.mjs` reports an already-merged branch as "already
// contained" and does nothing — where a false negative would silently drop exactly the thing this
// mechanism exists to surface. WRAPPED so a read failure here can never fail the close itself; any
// ledger record this close wrote has already landed.
/** @param {string|null} landed  the lane this run just read as merged, which is not waiting to land */
function printReportedUnlandedCarryForward(landed) {
  try {
    const rows = [];
    for (const l of readLanes(ROOT)) {
      if (l.status !== 'OPEN' || l.lane === landed) continue;
      const onBridge = reportOnBridge(BRIDGE, l.report);
      const v = reportedUnlandedVerdict(l, { reportExists: onBridge.found, branchLanded: false, now: Date.now() });
      if (v) rows.push({ lane: l.lane, v });
    }
    if (!rows.length) return;
    console.log('');
    console.log('CARRY THIS TO THE NEXT PICKUP — land these first:');
    for (const { lane, v } of rows) {
      const age = v.ageHoursSinceReport ?? v.ageHoursSinceOpen;
      console.log(`  ${lane}  ${v.headline}${age != null ? `  [${age.toFixed(1)}h]` : ''}`);
      console.log(`      ${v.landCmd}`);
    }
  } catch (e) {
    console.log(`\n  REPORTED-UNLANDED CARRY-FORWARD SKIPPED: ${String(e.message).split('\n')[0]}`);
  }
}

function safeRead(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

/** The report's own STATUS word, or null. `findStatus` reads LINES, not a blob. */
function statusWordOf(text) {
  if (!text) return null;
  return findStatus(String(text).split('\n'))?.word ?? null;
}

// Both sides with links resolved: Node resolves them in import.meta.url and not in argv[1], so started
// through a linked directory this compared unequal, and the close printed nothing and exited 0.
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  // A lock refusal names the live holder, or the state file that cannot be read, and a policy or prefix table that will not load names
  // the row. Print that, not a stack that buries it.
  main().catch((e) => {
    const said = String(e?.message ?? e);
    const refusal = e?.code === 'LOCK_HELD' || e?.code === 'LOCK_NO_STATE' ? said : /^(policy|prefixes|md-table): /.test(said) ? `REFUSED: ${said}` : null;
    console.error(refusal ?? String(e?.stack ?? e));
    process.exit(1);
  });
}
