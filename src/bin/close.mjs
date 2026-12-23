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
//   merged        every path the branch touched is byte-identical on main (content, not ancestry),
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
  classifyPath, gradeMerge, gradeGates, isBranchless, briefMatchesLaneOrKey,
  renameOnCloseVerdict, classifyPartialKind, partialStatusLabel,
  closeReportRefusal, inScopeVerdict, scopeCompliance, scopeDiffPlan,
  liveShaVerdict, verifyFormLabel, laneCommitFor, freshBaseFromRevList,
} from '../lib/close.mjs';
import { buildPlan, runBuild, resolveNpm } from '../lib/build.mjs';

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
const PATHS_ONLY = ['-z', '--name-only', '--no-renames', '--ignore-submodules=none'];
const pathList = (out) => (out === null ? null : [...new Set(out.split('\0').filter(Boolean))]);
const diffPaths = (dir, from, to) => pathList(gitRaw(dir, ['diff', ...PATHS_ONLY, from, to]));
/** The paths the commits in `range` changed, merges left out. */
const logPaths = (dir, ...range) => pathList(gitRaw(dir, ['log', ...PATHS_ONLY, '--no-merges', '--format=', ...range]));

/**
 * Each path's entry in one tree, mode and object together: a mode change, or a file swapped for a
 * symlink, can keep the same blob. A path the tree does not have is absent from the map. null means git
 * could not say. Asked for in batches, because one process per path is slow and one command line
 * holding every path is too long on Windows.
 */
function treeEntries(dir, rev, paths) {
  const out = new Map();
  for (let i = 0; i < paths.length;) {
    const batch = [];
    for (let size = 0; i < paths.length && (!batch.length || size + paths[i].length < 6000); i++) { batch.push(paths[i]); size += paths[i].length + 3; }
    const listed = gitRaw(dir, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', rev, '--', ...batch]);
    if (listed === null) return null;
    for (const e of listed.split('\0').filter(Boolean)) out.set(e.slice(e.indexOf('\t') + 1), e.slice(0, e.indexOf('\t')));
  }
  return out;
}

// ── WHICH CHANGES ARE THE LANE'S ──────────────────────────────────────────────────────────────
//
// Until a branch lands, its own work is everything main does not have. Once it has landed, by a merge
// or a fast-forward, and above all once it has been brought forward onto main, one graph holds both
// and a walk along it takes a neighbour's commit for the lane's, or misses what came in through a
// sub-branch. So each landing is found and measured by itself:
//
//   a commit of the lane's off main's own line   the oldest commit on that line that contains it is the
//                                                merge that landed it, and the lane's side of that merge
//                                                is what it landed
//   a commit ON main's own line                  the lane's only if the branch's reflog says the lane
//                                                made it there; a fast-forward or a rebase onto main
//                                                moves the branch without making anything
//
// The LAND record names a landing outright, and stands in for a base that was never recorded. When part
// of the branch is on main and neither the reflog nor a LAND record accounts for it, `why` says so and
// the caller records a skip.

const MAIN = '(?:refs\\/(?:heads|remotes)\\/)?(?:origin\\/)?main';
// What git writes in a branch's reflog. Only the start of an entry is git's: the rest can be a commit
// subject, and a subject may say anything.
const MADE_HERE = /^(?:commit|cherry-pick|am|revert)\b/;
const MERGED_IN = /^(?:merge|pull)\b[^:]*: Merge made/;
const REBASED = /^(?:rebase|pull)\b[^:]*\bfinish[^:]*: \S+ onto ([0-9a-f]{40,64})$/;
const BARE_PULL = /^pull(?: -\S+)*(?: origin)?: Fast-forward$/;
const BROUGHT_MAIN = new RegExp(`^(?:(?:merge|pull)(?: [^: ]+)* ${MAIN}: Fast-forward|branch: (?:Created|Reset) from ${MAIN}|branch: Reset to ${MAIN}|reset: moving to ${MAIN})$`);

/**
 * The lane's changes, newest first, each as the paths it changed and the two commits to read them in.
 * `touched` is every path the lane's commits changed on the way, for the scope gate. `pastLand` says the
 * lane has work newer than the merge its LAND record names, so that merge no longer stands for all of it.
 * @returns {{changes: Array<{paths:string[], was:string, is:string, touched:string[]}>, why: string|null, pastLand?: boolean}}
 */
function laneChanges({ repoDir, rec, tip, base, BASE, baseSha }) {
  const unread = { changes: [], why: 'git could not list the paths this branch touched' };
  const lines = (args) => git(repoDir, args)?.split('\n').filter(Boolean) ?? null;
  const contained = base === tip;
  const changes = [];
  /**
   * Work that `main` took back and the lane then merged into itself: at `at` the path is as it was at
   * OPEN, no commit of the lane's own put it back, and main has changed it since OPEN. Each such path is
   * read at the lane's newest commit to it. A lane that undid its own change is read there too, which
   * finds nothing to land; one that dropped a change main never had is left alone.
   */
  const takenBack = (paths, at, main) => {
    if (!rec.base || !paths.length) return [];
    const [before, after] = [rec.base, at].map((rev) => treeEntries(repoDir, rev, paths));
    if (!before || !after) return null;
    const found = [];
    for (const p of paths.filter((x) => !x.includes('\ufffd') && before.get(x) === after.get(x))) {
      // --full-history: git otherwise follows only the side of a merge that agrees with the result.
      const newest = (...range) => git(repoDir, ['--literal-pathspecs', 'log', '-1', '--full-history', '--topo-order', '--no-merges', '--format=%H', ...range, '--', p]);
      const [own, mains] = [newest(at, `^${main}`), newest(main, `^${rec.base}`)];
      if (own === null || mains === null) return null;
      if (own && mains) found.push({ paths: [p], was: rec.base, is: own, touched: [] });
    }
    return found;
  };
  const net = diffPaths(repoDir, base, tip);
  if (net === null) return unread;
  if (!contained) {
    changes.push({ paths: net, was: base, is: tip, touched: net });
    // A lane whose work was squashed onto main and that then brought main in has no net difference left.
    const rest = rec.base ? logPaths(repoDir, tip, `^${baseSha}`) : [];
    if (rest === null) return unread;
    const since = rec.base ? diffPaths(repoDir, rec.base, tip) : [];
    if (since === null) return unread;
    const left = rest.filter((p) => !net.includes(p));
    const gone = takenBack(left, tip, baseSha);
    if (!gone) return unread;
    changes.push(...gone);
    changes.push({ paths: left, was: rec.base, is: tip, touched: left.filter((p) => since.includes(p)) });
  }

  const landMerge = rec.land?.merge ? git(repoDir, ['rev-parse', '--verify', '--quiet', `${rec.land.merge}^{commit}`]) : null;
  const landTip = rec.land?.tip ? git(repoDir, ['rev-parse', '--verify', '--quiet', `${rec.land.tip}^{commit}`]) : null;
  /** What one merge brought onto the line it was made on, from the side that holds `own`. */
  const landing = (merge, own) => {
    const [first, ...sides] = lines(['rev-parse', `${merge}^@`]) ?? [];
    const side = sides.find((p) => !own || git(repoDir, ['merge-base', '--is-ancestor', own, p]) !== null);
    if (!side) return null;
    // That side can be an integration branch, or a neighbour's the lane was merged into: what the lane
    // brought to it is read from the lane's own newest commit there, and what the side made of those files
    // after that is what it landed.
    const at = own ?? side;
    const fork = git(repoDir, ['merge-base', first, side]);
    const cut = git(repoDir, ['merge-base', first, at]);
    const landed = fork && diffPaths(repoDir, fork, side);
    const net = cut && diffPaths(repoDir, cut, at);
    const walked = logPaths(repoDir, at, `^${first}`);
    // A file only the landing itself changed, such as a conflict's resolution, is on main because of it.
    const extra = diffPaths(repoDir, first, merge);
    if (!landed || !net || !walked || !extra) return null;
    const mine = [...new Set([...net, ...walked])];
    const gone = takenBack(mine.filter((p) => !landed.includes(p)), at, first);
    if (!gone) return null;
    return [
      ...gone,
      { paths: mine.filter((p) => landed.includes(p)), was: fork, is: side, touched: mine },
      { paths: mine.filter((p) => !landed.includes(p)), was: cut, is: at, touched: [] },
      { paths: extra.filter((p) => !landed.includes(p)), was: first, is: merge, touched: [] },
    ];
  };

  if (!rec.base) {
    if (!landMerge) return { changes, why: contained ? 'the branch is contained in main and no base was recorded at OPEN, so which paths it changed could not be measured' : null };
    // Work made after that merge and already on main has nothing to tell it from a neighbour's.
    if (contained && git(repoDir, ['merge-base', '--is-ancestor', tip, landMerge]) === null) return { changes, why: 'the branch moved on along main after the merge the LAND record names, and no base was recorded at OPEN, so which of those commits are its own could not be measured' };
    const landed = landing(landMerge, landTip) ?? landing(landMerge, null);
    return landed ? { changes: [...changes, ...landed], why: null } : unread;
  }

  const mainLine = lines(['rev-list', '--first-parent', baseSha, `^${rec.base}`]);
  const onMain = lines(['rev-list', baseSha, `^${rec.base}`]);
  const ofBranch = lines(['rev-list', tip, `^${rec.base}`]);
  const reflog = lines(['reflog', 'show', '--format=%H %gs', `refs/heads/${rec.branch}`]);
  if (!mainLine || !onMain || !ofBranch || !reflog) return unread;
  const inMain = new Set(onMain);
  const shared = new Set(ofBranch.filter((c) => inMain.has(c)));

  /** @type {Array<{at:number, found:Array<{paths:string[], was:string, is:string, touched:string[]}>}>} */
  const landings = [];
  // A bare pull brings main in only when main is what the branch follows. Otherwise it is the lane's own
  // branch, pushed from another checkout.
  const follows = git(repoDir, ['for-each-ref', '--format=%(upstream)', `refs/heads/${rec.branch}`]);
  const broughtMain = (said) => BROUGHT_MAIN.test(said) || (BARE_PULL.test(said) && new RegExp(`^${MAIN}$`).test(follows ?? ''));
  const seen = new Set(); // commits a landing already accounts for
  const brought = new Set(); // commits the branch only moved to, because main was there
  const unexplained = new Map(); // commit -> where the branch was reset to after it had been there
  const resets = [];
  /** Measure one commit the branch has been at. false means git could not. */
  const add = (commit, said) => {
    if (!shared.has(commit) || seen.has(commit)) return true;
    const onto = REBASED.exec(said)?.[1];
    if (broughtMain(said) || onto === commit) { brought.add(commit); return true; }
    if (mainLine.includes(commit)) {
      if (!onto && !MADE_HERE.test(said) && !MERGED_IN.test(said)) { unexplained.set(commit, [...resets]); return true; }
      const parents = lines(['rev-parse', `${commit}^@`]);
      if (!parents) return false;
      const from = onto ?? parents[0];
      // A merge the lane made of main holds the neighbours' files too. What the lane wrote in it is what
      // matches neither side.
      const subject = parents.length > 1 && !onto ? `${said}\n${git(repoDir, ['log', '-1', '--format=%s', commit])}` : '';
      const ofMain = new RegExp(`^merge ${MAIN}:|^Merge (?:remote-tracking )?branch '${MAIN}'`, 'm').test(subject);
      const paths = ofMain
        ? pathList(gitRaw(repoDir, ['diff-tree', '-c', ...PATHS_ONLY, '-r', '--no-commit-id', commit]))
        : diffPaths(repoDir, from, commit);
      if (!paths) return false;
      seen.add(commit);
      landings.push({ at: mainLine.indexOf(commit), found: [{ paths, was: from, is: commit, touched: paths }] });
      return true;
    }
    const after = lines(['rev-list', '--ancestry-path', baseSha, `^${commit}`]);
    const at = after ? mainLine.findLastIndex((c) => after.includes(c)) : -1;
    const found = at < 0 ? null : landing(mainLine[at], commit);
    const landed = at < 0 ? null : lines(['rev-list', mainLine[at], `^${mainLine[at]}^1`]);
    if (!found || !landed) return false;
    for (const c of landed) seen.add(c);
    landings.push({ at, found });
    return true;
  };
  if (landMerge && inMain.has(landMerge)) {
    const found = landing(landMerge, landTip) ?? landing(landMerge, null);
    const landed = lines(['rev-list', landMerge, `^${landMerge}^1`]);
    if (!found || !landed) return unread;
    for (const c of landed) seen.add(c);
    landings.push({ at: mainLine.indexOf(landMerge), found });
  }
  for (const entry of reflog) {
    const [commit, said] = [entry.slice(0, entry.indexOf(' ')), entry.slice(entry.indexOf(' ') + 1)];
    if (!add(commit, said)) return unread;
    if (/^reset: moving to /.test(said)) resets.push(commit);
  }
  landings.sort((a, b) => a.at - b.at);

  // A reflog that does not reach back to where the lane was cut has lost entries, and an entry on main's
  // line that says neither "made here" nor "main was brought in" could be either.
  const oldest = reflog.at(-1)?.split(' ')[0];
  const whole = oldest !== undefined && git(repoDir, ['merge-base', '--is-ancestor', oldest, rec.base]) !== null;
  const recorded = landMerge && rec.land.tip === tip;
  // A move the lane has since taken back, by resetting to a commit from before it, is not one it still holds.
  const lost = [...unexplained].some(([c, after]) => !seen.has(c) && !brought.has(c) && after.every((r) => git(repoDir, ['merge-base', '--is-ancestor', c, r]) !== null));
  const landAt = mainLine.indexOf(landMerge ?? '');
  const pastLand = landAt >= 0 && (changes.some((c) => c.paths.length) || landings.some((l) => l.at < landAt && l.found.some((f) => f.paths.length)));

  if (shared.size && !recorded && (!whole || lost)) {
    return { changes: [...changes, ...landings.flatMap((l) => l.found)], pastLand, why: `part of ${rec.branch} is on main, and ${whole ? 'its reflog does not say how it got there' : 'its reflog does not reach back to OPEN'} and no LAND record names this tip, so which of those commits are the lane's could not be measured${whole ? `. A fast-forward to a commit id or to FETCH_HEAD reads like this: put the branch back on the lane's own last commit, bring main in by name with git merge ${BASE}, and close again` : ''}` };
  }
  return { changes: [...changes, ...landings.flatMap((l) => l.found)], why: null, pastLand };
}

/** Compare each path at the lane's last change to it with main. */
function comparePaths(repoDir, changes, baseSha) {
  const paths = [];
  const seen = new Set();
  for (const c of changes) {
    const mine = c.paths.filter((p) => !seen.has(p));
    if (!mine.length) continue;
    const [was, is, main] = [c.was, c.is, baseSha].map((rev) => treeEntries(repoDir, rev, mine));
    for (const p of mine) {
      seen.add(p);
      // A name that is not UTF-8 cannot be handed back to git from here, so it was not looked up.
      const unread = !was || !is || !main || p.includes('\ufffd');
      paths.push({ path: p, verdict: unread ? 'UNMEASURED' : classifyPath(was.get(p) ?? '', is.get(p) ?? '', main.get(p) ?? '') });
    }
  }
  return paths;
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
// every path the branch touched is compared blob-by-blob against main. See classifyPath.
//
// THE GRAPH IS NOT ASKED EVEN WHEN IT LOOKS OBVIOUS. Once a branch is merged its merge base is its own
// tip and the diff is empty. That used to read "its content landed", so a lane reverted on main a
// minute later graded yes, and so did a branch with no commit on it. Now each change the lane made is
// compared where the lane made it (laneChanges above). No way to tell whose the changes are, or no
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
  const paths = comparePaths(repoDir, own.changes, baseSha);
  const total = paths.length;
  const unread = paths.filter((p) => p.verdict === 'UNMEASURED').map((p) => p.path);
  const g = gradeMerge(paths);
  const left = worktree ? uncommittedPaths(worktree, rec.scope ?? []) : [];
  const measured = { base, own, left };
  if (left?.length) {
    return { ...measured, value: 'no', note: `${left.length} path(s) in the lane's worktree are on no commit, so they cannot be on ${BASE}: ${left.slice(0, 8).join(', ')}${left.length > 8 ? ` (+${left.length - 8} more)` : ''}. Commit them, restore them, or ignore them if a build wrote them${g.merged === 'no' ? `. Also, ${mergeNote(g, total, BASE)}` : ''}` };
  }
  if (g.merged === 'no') return { ...measured, value: 'no', note: mergeNote(g, total, BASE) };
  const skipped = (why) => ({ ...measured, ...skip(why, base) });
  if (own.why) return skipped(own.why);
  if (unread.length) return skipped(`${unread.length} of ${total} touched path(s) could not be read from git: ${unread.slice(0, 8).join(', ')}`);
  if (left === null) return skipped("git could not say whether the lane's worktree holds uncommitted work");
  // Finished work can sit on a detached HEAD, or on a second branch checked out in the lane's worktree.
  const stray = worktree ? git(worktree, ['rev-list', 'HEAD', `^${tip}`, `^${baseSha}`]) : '';
  if (stray !== '') return skipped(stray === null ? "git could not read the commit the lane's worktree is on" : `the lane's worktree is on ${stray.split('\n')[0].slice(0, 8)}, which holds ${stray.split('\n').length} commit(s) that are on neither ${rec.branch} nor ${BASE}, so they were not compared. Put them on ${rec.branch}, or move the worktree back to it`);
  if (!fetched) return skipped(`origin could not be fetched, so ${BASE} is only what this checkout last saw`);
  if (paths.every((p) => p.verdict === 'UNTOUCHED')) {
    return rec.declaredNone
      ? { ...measured, value: 'yes', note: 'this lane declared Touches: none and its branch changes no file, so there is nothing to land' }
      : skipped('this branch changes no file of its own, so nothing of it could be looked for on main');
  }
  return { ...measured, value: 'yes', note: mergeNote(g, total, BASE) };
}

/** The merged gate's sentence. Named paths, never a bare verdict: "no" has to say which files. */
function mergeNote(g, total, BASE) {
  if (g.merged === 'yes') return `all ${total} touched path(s) are byte-identical on ${BASE}`;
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
  if (gitRepo && !isBranchless(rec.branch) && fs.existsSync(checkoutDir)) {
    const head = git(checkoutDir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (!tip || !head || git(repoDir, ['merge-base', '--is-ancestor', tip, head]) === null) {
      // A branch with nothing to build has nothing left unbuilt, wherever its worktree went. The branch's
      // own package.json is asked, not the one in the checkout.
      const listed = tip && !rp?.build ? git(repoDir, ['ls-tree', '--full-tree', tip, '--', 'package.json']) : null;
      const scripts = listed ? ownScripts(git(repoDir, ['show', `${tip}:package.json`])) : null;
      if (listed === '' || (scripts && !scripts.build))
        return { value: 'n/a', note: `the branch ${rec.branch} has no \`build\` script, so there is no build to run. Recorded as N/A, not as a skip: nothing was left unmeasured.`, tail: '', label: undefined };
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
  const buildLeft = laneTree && merged.left ? (uncommittedPaths(laneTree, rec.scope ?? []) ?? []).filter((p) => !merged.left.includes(p)) : [];

  // ---- live
  const live = await gateLive({ rp, rec, tip, pastLand: merged.own?.pastLand ?? false, repoDir, gitRepo, checkoutDir, proofOverride });

  // ---- in-scope
  //
  // The allocator proved two lanes' DECLARED scopes disjoint before letting them share a repo.
  // That proof is worth nothing if a lane can then edit outside its declaration.
  // WHICH COMMITS: laneChanges above. The merge-base diff until the branch lands, then the lane's own
  // side of each landing. A plain diff from the base recorded at OPEN would name a neighbour's files
  // (scopeDiffPlan in lib/close.mjs, which also words the reading printed here).
  //
  // WHICH GRADE: inScopeVerdict in lib/close.mjs, where a Touches: none lane that committed files
  // grades no with the paths named rather than n/a.
  let inScope = { value: 'n/a', note: 'this lane declared no file scope, so it held the repo alone and there is nothing to breach.' };
  const declared = rec.scope ?? [];
  if (gitRepo && !isBranchless(rec.branch) && (declared.length || rec.declaredNone)) {
    const plan = scopeDiffPlan({
      recordedBase: rec.base ?? null,
      mergeBase: merged.base,
      branchTip: tip,
    });
    // The same changes the merged gate compared, so the two gates can never disagree about whose they are.
    const own = merged.own;
    const touched = [...new Set((own?.changes ?? []).flatMap((c) => c.touched))];
    const why = own ? own.why : plan.note;
    const v = inScopeVerdict({ touched, scope: declared, declaredNone: rec.declaredNone });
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
