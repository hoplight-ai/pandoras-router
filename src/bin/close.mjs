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
import { linesOf, MOVED, net, same, says, stillOpen, takeOut } from '../lib/survival.mjs';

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
/** What the commits in `range` wrote, newest first. `merges` says what a merge wrote: `-c`, only what it left as neither parent had it. */
const logWrites = (dir, merges, range) => rawWrites(gitRaw(dir, ['log', ...merges, '--topo-order', '--format=%H', ...RAW, ...range]));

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
// THE RULE. The lane owes main everything its own commits did to each path since OPEN, in every pass, and
// main has it when, starting from the commit that brought it there, all of it can be taken out of main's
// head again, and nothing more.
//
//   its own commits   what the branch holds and main does not; and for each commit the branch has been at
//                     that is on main now, what that commit brought there. Off main's own line that is
//                     everything the oldest merge on the line that contains it did not already have. On the
//                     line it is the lane's only if the branch's reflog says the lane made it there: a
//                     fast-forward or a rebase onto main moves the branch without making anything. A LAND
//                     record names a commit the branch was at when the reflog cannot. Commits a rebase or a
//                     reset left out of the branch count once main has held what they did.
//   where it landed   the merge that has the lane's commit behind it. A squash or a cherry-pick leaves no
//                     trace in the graph: it is the commit of main's that some of the lane's work was
//                     missing before, and none after. That commit's version is known to hold the work.
//   what they did     the lane's version of a path against the same version without the lane's work, which
//                     is what main had where the lane last stood on it, with what had landed taken out.
//   does main have it  take each landing out of main's head (lib/survival.mjs), newest first. MERGED: all of
//                     it was there, and it is all the lane did. NOT-MERGED: a line it added is missing, one
//                     it removed is back, or some of it never landed. MAIN-MOVED: somebody else's lines
//                     stand where it was, or the file is gone. Undoing is work too: what the lane took out
//                     again after it had landed must be gone from main.
//
// WHY NOT MERGE THE WORK INTO MAIN AGAIN and see whether main changes. Code repeats itself, and git lines a
// `}` up with another function's: it puts the same function in twice, without a conflict, in a file that
// has it. Taking out alone is no proof either, because a deletion that never landed leaves nothing to take
// out. So it always starts from a version known to hold the work.
//
// A path git could not read is UNMEASURED, and the skip names it. When it is the commits that
// cannot be told apart, `why` says so and the caller records a skip.

/** Versions as lines, their blobs read from git in batches. `lines` throws for one git could not give. */
function linesReader(repoDir) {
  const known = new Map();
  const load = (versions) => {
    const want = [...new Set(versions)].filter((v) => !known.has(v));
    for (const v of want) known.set(v, v.startsWith('100') ? null : linesOf(v));
    const blobs = want.filter((v) => v.startsWith('100'));
    for (let i = 0; i < blobs.length; i += 500) {
      const batch = blobs.slice(i, i + 500);
      const r = spawnSync('git', ['-C', repoDir, 'cat-file', '--batch'], { input: batch.map((v) => `${v.split(' ')[1]}\n`).join(''), maxBuffer: 1024 * 1024 * 1024 });
      if (r.error || r.status !== 0) continue;
      let at = 0;
      for (const v of batch) {
        const head = r.stdout.indexOf(10, at) + 1;
        const size = / blob (\d+)$/.exec(r.stdout.toString('latin1', at, head - 1))?.[1];
        at = head;
        if (size === undefined) continue;
        at += Number(size);
        known.set(v, linesOf(v, r.stdout.toString('latin1', head, at))); // latin1, so that every byte survives
        at++;
      }
    }
  };
  return { load, lines(v) { load([v]); const l = known.get(v); if (!l) throw new Error(`git could not read ${v}`); return l; } };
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
  const graph = new Map(lines(['log', '--format=%H%x09%P%x09%at %s', '--ignore-missing', tip, ...named, ...left, ...since])?.map((l) => {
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
  const wrote = history.length ? logWrites(repoDir, ['-c'], [tip, ...named, ...left, ...since, '--ignore-missing']) : [];
  const heads = [...new Set([tip, ...landings.map((l) => l.src)])].filter((c) => lanes.has(c));
  const nets = heads.map((c) => { const { on } = upTo(c); return on ? rawWrites(gitRaw(repoDir, ['diff', ...RAW, on, c])) : []; });
  // Every write along the first parents, a merge's against its first: what a commit left is what the last of these left.
  const steps = history.length ? logWrites(repoDir, ['-m', '--first-parent'], [tip, ...landings.map((l) => l.src), ...named, ...left, ...since, '--ignore-missing']) : [];
  if (!wrote || !steps || nets.includes(null)) return unread;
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
    extra.push(...added.filter((w) => w.after !== (had.get(w.path) ?? '')));
  }
  const all = [...by.keys(), ...extra.map((w) => w.path)];
  const trees = memo((rev) => treeVersions(repoDir, rev, all));
  const stepped = new Map();
  for (const { commit, path, after } of steps) { if (!stepped.has(commit)) stepped.set(commit, new Map()); stepped.get(commit).set(path, after); }
  const versionAt = (rev, path) => {
    let at = rev;
    while (lanes.has(at) && stepped.has(at) && !stepped.get(at).has(path) && graph.get(at)?.length) at = graph.get(at)[0];
    const v = lanes.has(at) ? stepped.get(at)?.get(path) : undefined;
    if (v !== undefined) return v;
    const tree = trees(at);
    if (!tree) throw new Error('git could not list a tree');
    return tree.get(path) ?? '';
  };

  // ---- does main have it
  const reader = linesReader(repoDir);
  const onLine = history.length ? logWrites(repoDir, ['-m', '--first-parent'], [baseSha, ...(rec.base ? since : [`^${base}`])]) : [];
  if (!onLine) return unread;
  const arrived = Map.groupBy(onLine.reverse(), (w) => w.path);
  const within = memo((pair) => inside(...pair.split(' ')));
  /** Whether main's commit `on` came after this landing. */
  const after = (l, on) => (line.has(on) && line.has(l.merge) ? line.get(on) <= line.get(l.merge) : within(`${l.merge} ${on}`) || (l.src !== l.merge && within(`${l.src} ${on}`)));

  /** The lane's commits that count for a path, newest first: its own, and what a landing left out of the branch, unless a rebase copied it. */
  const countable = (path, landed) => {
    const of = new Set(by.get(path));
    const kept = new Set([...of].filter((c) => own.has(c)).map((c) => written.get(c)));
    return history.filter((c) => of.has(c) && (own.has(c) || (!kept.has(written.get(c)) && landed.some((l) => l.work && upTo(l.src).mine.has(c)))));
  };
  /** One path: the lane's work on it as each commit had it, where it landed, and what is left of it on main. */
  const measure = (path) => {
    const landed = landings.map((l) => ({ ...l, work: null }));
    const read = (rev) => reader.lines(versionAt(rev, path));
    /** Main's version at `on` with every landing before it taken out, and what of them it had lost. */
    const without = memo((on) => {
      let bare = on ? read(on) : [];
      const [lost, seen] = [[], []];
      for (const l of on ? landed.filter((l) => after(l, on)).sort((a, b) => line.get(a.merge) - line.get(b.merge)) : []) {
        if (seen.some((s) => covers(s.src, l))) continue;
        seen.push(l);
        const work = l.work ?? workAt(l.src);
        const r = takeOut(work.held, work.bare, bare);
        bare = r.left;
        // What an earlier landing lost can be back on main since.
        for (const o of work.lost) { const again = takeOut(o.held, o.bare, bare); if (again.gaps.length) lost.push(o); else bare = again.left; }
        if (r.gaps.length) lost.push({ held: work.held, bare: work.bare, gaps: r.gaps });
      }
      return { bare, lost };
    });
    /** The lane's version at `c`, the same without the lane's work, and what main lost of it that the lane has not put back. */
    const workAt = memo((c) => {
      const { on } = upTo(c);
      const { bare, lost } = without(on);
      return { held: read(c), bare, lost: lost.map((o) => ({ ...o, gaps: stillOpen(o.gaps, takeOut(o.held, o.bare, read(c)).gaps) })).filter((o) => o.gaps.length) };
    });
    /** Whether the lane's commit `c` stands on this landing, or on the commits it landed, or on rebased copies of them. */
    const covers = (c, l) => {
      const { mine, on } = upTo(c);
      if (mine.has(l.src) || (on && after(l, on))) return true;
      const stamps = new Set(by.get(path)?.filter((x) => mine.has(x)).map((x) => written.get(x)));
      return [...upTo(l.src).mine].every((x) => !by.get(path)?.includes(x) || (graph.get(x)?.length ?? 0) > 1 || stamps.has(written.get(x)));
    };

    // A squash or a rebase on the host leaves no trace in the graph: it is the commit of main's that something
    // was missing before, and nothing after. That is the work, or the one step a commit took, when it undid
    // work that is there. Of several commits it is the first that has main's very version, or else the one
    // whose work it brought most of.
    const overlap = (held, bare, came) => {
      const did = net(held, bare);
      if (!did.size) return came.size || same(held, bare) ? 0 : 1;
      return [...did].reduce((n, [l, k]) => n + Math.max(0, Math.min(Math.abs(k), Math.sign(k) * (came.get(l) ?? 0))), 0);
    };
    let waiting = history.filter((c) => stepped.get(c)?.has(path)).reverse().sort((a, b) => Number(own.has(b)) - Number(own.has(a)));
    for (const w of waiting.length ? arrived.get(path) ?? [] : []) {
      if (landings.some((l) => l.merge === w.commit)) continue; // what that one brought is known
      const [before, now] = [reader.lines(w.before[0]), reader.lines(w.after)];
      const came = net(now, before);
      const fits = waiting.filter((c) => {
        const { on } = upTo(c);
        return !landings.some((l) => line.get(l.merge) >= line.get(w.commit) && upTo(l.src).mine.has(c))
          && !(on && (line.has(on) ? line.get(on) <= line.get(w.commit) : within(`${w.commit} ${on}`)));
      }).map((c) => {
        const { held, bare } = workAt(c);
        const [parent, second] = graph.get(c) ?? [];
        const steps = [bare, ...(parent && !second ? [read(parent)] : [])].map((from) => ({ from, n: overlap(held, from, came) }));
        return { c, held, bare, steps, exact: versionAt(c, path) === w.after };
      }).filter(({ steps, exact }) => exact || steps.some((s) => s.n))
        .sort((a, b) => Number(b.exact) - Number(a.exact) || (a.exact ? 0 : b.steps[0].n - a.steps[0].n || (b.steps[1]?.n ?? 0) - (a.steps[1]?.n ?? 0)));
      const { c } = fits.find(({ exact, held, bare, steps }) => exact || (!takeOut(held, bare, now).gaps.length
        && steps.some(({ from, n }) => n && takeOut(held, from, before).gaps.length && !takeOut(held, from, now).gaps.length))) ?? {};
      if (!c) continue;
      const { held, bare, lost } = workAt(c);
      landed.push({ src: c, merge: w.commit, work: { held: now, bare: takeOut(held, bare, now).left, lost } });
      waiting = waiting.filter((x) => !upTo(c).mine.has(x));
    }

    // A change that had landed and that the lane's own hand then took out again must not be back, whichever
    // merge put it back, unless the lane has since changed those lines once more.
    const commits = countable(path, landed);
    const brought = landed.map((l) => { const { held, bare } = l.work ?? workAt(l.src); return { l, lines: net(held, bare) }; });
    let undone = [];
    const main = without(baseSha);
    const mine = lanes.has(tip) ? workAt(tip) : { held: read(tip), ...without(tip) };
    const missing = new Map([...main.lost, ...mine.lost].flatMap((o) => o.gaps.map((gap) => [gap, { of: o, made: 0, undone: 0 }])));
    for (const c of commits.toReversed()) {
      const [parent, second] = graph.get(c) ?? [];
      const before = brought.filter(({ l }) => l.src !== c && covers(c, l));
      if (!parent || second || (!before.length && !undone.length && !missing.size)) continue;
      const [held, bare] = [read(c), read(parent)];
      const did = net(held, bare);
      // What main lost and the lane's own hand took out as often as it put it in is not missing.
      for (const [gap, times] of missing) {
        const saying = [...gap.lost.keys()].some(says) ? says : () => true;
        const [had, has] = [bare, held].map((v) => !takeOut(times.of.held, times.of.bare, v).gaps.some((g) => g.lost.has(MOVED) || [...gap.lost].every(([l, k]) => !saying(l) || k * (g.lost.get(l) ?? 0) > 0)));
        if (has && !had) times.made++;
        else if (had && !has && [...gap.lost].every(([l, k]) => !saying(l) || k * (did.get(l) ?? 0) < 0)) times.undone++;
      }
      undone = undone.filter((u) => !u.telling.some((l) => u.lines.get(l) * (did.get(l) ?? 0) < 0));
      const lines = new Map([...did].filter(([y, k]) => before.some((b) => k * (b.lines.get(y) ?? 0) < 0)));
      const [a, b] = [net(held, []), net(bare, [])];
      const [saying, once] = [[...lines.keys()].filter(says), (l) => (a.get(l) ?? 0) + (b.get(l) ?? 0) === 1];
      if (lines.size) undone.push({ held, bare, lines, telling: saying.some(once) ? saying.filter(once) : saying });
    }
    const back = undone.some((u) => takeOut(u.held, u.bare, read(baseSha)).gaps.some((gap) => [...gap.lost.keys()].some((l) => l === MOVED || u.lines.has(l))));
    const open = (work) => work.lost.flatMap((o) => o.gaps).filter((gap) => {
      const { made, undone } = missing.get(gap) ?? { made: 1, undone: 0 };
      return undone < Math.max(made, 1);
    });
    const others = landed.filter((l) => (lanes.has(tip) ? !covers(tip, l) : !after(l, tip)));
    const owed = [mine, ...others.map((l) => l.work ?? workAt(l.src))].flatMap((w) => [net(w.held, w.bare), ...open(w).map((gap) => gap.lost)]);
    // Lines that only changed places leave no count behind, so what no landing brought is looked for itself.
    const loose = commits.some((c) => !landed.some((l) => upTo(l.src).mine.has(c)));
    const late = loose ? takeOut(mine.held, mine.bare, read(baseSha)).gaps : [];
    return { bare: main.bare, lost: [...open(main), ...late], mine, landed, owed, commits, back };
  };

  const now = memo((path) => versionAt(baseSha, path));
  const sum = (maps) => { const n = new Map(); for (const m of maps) for (const [l, k] of m) { n.set(l, (n.get(l) ?? 0) + k); if (!n.get(l)) n.delete(l); } return n; };
  /** Somebody else's lines stand where the work was, or the file is gone; or main never had it, or has it as the lane first left it. */
  const gone = (path, commits, work, gaps = takeOut(work.held, work.bare, reader.lines(now(path))).gaps) =>
    !commits.some((c) => versionAt(c, path) === now(path)) && ((!now(path) && work.bare.length) || gaps.some((gap) => gap.instead.some((l) => !gap.lost.has(l)))) ? 'MAIN-MOVED' : 'NOT-MERGED';
  const work = new Map(); // path -> the lane's commits that count
  const paths = [];
  const usual = [baseSha, ...heads.flatMap((c) => [c, upTo(c).on])].filter((c) => c !== null);
  try {
    reader.load(all.flatMap((path) => usual.map((c) => versionAt(c, path))));
    reader.load([...by.keys()].filter((path) => arrived.has(path)).flatMap((path) => {
      const waiting = history.filter((c) => stepped.get(c)?.has(path));
      return waiting.length ? [...waiting.flatMap((c) => [c, upTo(c).on]).filter((c) => c !== null).map((c) => versionAt(c, path)), ...(arrived.get(path) ?? []).flatMap((w) => [w.before[0], w.after])] : [];
    }));
  } catch { return unread; }
  for (const path of by.keys()) {
    try {
      // A name that is not UTF-8 cannot be handed back to git from here, so it was not looked up.
      if (path.includes('\ufffd')) throw new Error('not looked up');
      const { bare, lost, mine, landed, owed, commits, back } = measure(path);
      if (!commits.length) continue;
      work.set(path, commits);
      const [has, due] = [net(reader.lines(now(path)), bare), sum(owed)];
      const newest = landed.toSorted((a, b) => line.get(a.merge) - line.get(b.merge))[0];
      const none = !back && !due.size && !has.size && same(mine.held, mine.bare) && same(reader.lines(now(path)), bare);
      const all = !back && !lost.length && has.size === due.size && [...due].every(([l, k]) => has.get(l) === k);
      paths.push({ path, verdict: none ? 'UNTOUCHED' : all ? 'MERGED' : gone(path, commits, mine, lost.length ? lost : undefined), beside: newest && versionAt(newest.src, path) !== now(path) });
    } catch {
      if (!countable(path, []).length) continue;
      work.set(path, countable(path, []));
      paths.push({ path, verdict: 'UNMEASURED' });
    }
  }
  for (const { path, before, after } of extra) {
    try {
      const work = { held: reader.lines(after), bare: reader.lines(before[0]) };
      paths.push({ path, verdict: takeOut(work.held, work.bare, reader.lines(now(path))).gaps.length ? gone(path, [], work) : 'MERGED', beside: after !== now(path) });
    } catch { paths.push({ path, verdict: 'UNMEASURED' }); }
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
// the lane's work on every path is looked for in main's version, line by line.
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
  const moved = (g.moved ?? []).map((p) => p.path);
  const more = unmerged.length - 8;
  const lead = unmerged.length
    ? `${unmerged.length} of ${total} touched path(s) are NOT on ${BASE}: ${unmerged.slice(0, 8).join(', ')}${more > 0 ? ` (+${more} more)` : ''}`
    : `all ${total} touched path(s) reached ${BASE}`;
  return lead
    + (moved.length ? `. ${moved.length} path(s) MOVED on ${BASE} after this branch touched them, which is a separate hazard — somebody else edited them: ${moved.slice(0, 4).join(', ')}` : '');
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
