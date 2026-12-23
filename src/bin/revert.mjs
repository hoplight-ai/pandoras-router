#!/usr/bin/env node
// @ts-check
// revert.mjs — `pandoras-router revert <lane>`: find the merge a lane landed as, reverse it, and
// write a record saying so.
//
// WHAT THIS COMMAND NEVER DOES, said here first because a command named `revert` invites the wrong
// assumption: IT NEVER FORCE-PUSHES, AND IT NEVER DELETES A BRANCH. A revert here is a new commit on
// main that reverses a merge; history is added to, never rewritten. The lane's branch and its tip
// stay exactly where they are, because that tip is the record of what the lane wrote and reverting
// the merge does not make it untrue.
//
// It also does not push. It makes a local commit on main and stops, printing the one line a dispatcher
// runs next: it puts that commit on a branch of its own on the remote, ready for a pull request. (It
// used to say to push the LANE's branch, which main already contains and the revert is not on, so the
// pull request came out empty and the lane's work stayed live.)
//
//   pandoras-router revert <lane>              revert the lane's LAND merge, commit, stop
//   pandoras-router revert <lane> --dry-run    print the plan, run nothing, write nothing
//
// HOW IT DECIDES WHAT TO REVERSE: see lib/revert.mjs's `planRevert`, which reads the ledger LAND
// record for the lane and refuses (naming its own fix) when the lane never landed, landed more than
// once, or was already reverted. Everything below that is repository state this file measures itself
// — read-only through lib/gitread.mjs — plus the one write: `git revert -m 1 <merge>`, spawned as an
// argument array with no shell, the same discipline `src/lib/build.mjs` uses to run npm (see
// docs/THREAT-MODEL.md).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { readLanes, recordRevert } from '../lib/lanes.mjs';
import { git, repoDirFor, isRepo, branchOf, dirtyCount } from '../lib/gitread.mjs';
import { planRevert, repoStateRefusal, mergeShapeRefusal, revertArgs } from '../lib/revert.mjs';
import { argRefusal, commandPath } from '../lib/land.mjs';
import { withLock } from '../lib/lock.mjs';
import { cellText, shellActive } from '../lib/claims.mjs';

/**
 * The whole command, run under the state lock: the revert and its REVERT record are one step, so a
 * second dispatcher waits and is then refused by the record, and a revert that cannot reach the ledger
 * never starts. A dry run writes nothing and takes no lock.
 *
 * Dependency-injected so a test can run it against a throwaway repository with a
 * real or a fake `spawnSync`. Production always uses the real one; only tests pass a fake.
 *
 * The result shape is uniform — `ok`, `why`, `plan`, `dryRun` and `revertCommit` are always
 * present, null (or false) when they do not apply — the same convention `lib/revert.mjs`'s
 * `planRevert` uses, and for the same reason: it narrows cleanly through `@ts-check`.
 *
 * @param {{root:string, lane:string, dryRun?:boolean, who?:string, spawnSync?:typeof nodeSpawnSync}} p
 * @returns {{ok:boolean, why:string|null, plan:object|null, dryRun:boolean, revertCommit:string|null}}
 */
export function runRevert({ root, lane, dryRun = false, who = process.env.USER || 'unknown', spawnSync = nodeSpawnSync }) {
  const go = () => revertLane({ root, lane, dryRun, who, spawnSync });
  // Refused on the ledger alone: answered without waiting for a lock (or needing a place to put one).
  return dryRun || !planRevert(lane, readLanes(root)).ok ? go() : withLock(root, go);
}

function revertLane({ root, lane, dryRun, who, spawnSync }) {
  const refuse = (why) => ({ ok: false, why, plan: null, dryRun: false, revertCommit: null });

  const lanes = readLanes(root);
  const plan = planRevert(lane, lanes);
  if (!plan.ok) return refuse(plan.why);

  const repoDir = repoDirFor(root, plan.repo);
  if (!isRepo(repoDir)) {
    return refuse(`${plan.repo}'s own checkout is not a git repository at ${path.relative(root, repoDir)}.`);
  }

  const onMain = branchOf(repoDir) === 'main';
  const dirty = dirtyCount(repoDir) ?? 0;
  const state = repoStateRefusal({ onMain, dirty, repo: plan.repo });
  if (!state.ok) return refuse(state.why);

  // The first-parent rule only means anything on a real merge: confirm the recorded merge sha still
  // names a commit with two parents before anything writes.
  const parentsOut = git(repoDir, ['rev-list', '--parents', '-n1', plan.merge]);
  const parentCount = parentsOut ? parentsOut.trim().split(/\s+/).filter(Boolean).length - 1 : 0;
  const shape = mergeShapeRefusal({ merge: plan.merge, parentCount });
  if (!shape.ok) return refuse(shape.why);

  const args = revertArgs(plan.merge);
  const at = commandPath(repoDir);
  if (shellActive(path.relative(process.cwd(), repoDir))) console.log(`the repository is at ${repoDir}; its path holds a character quotes do not make safe, so the commands below leave it out`);
  console.log(`revert — lane ${plan.lane}   (${plan.repo}, reversing merge ${plan.merge.slice(0, 12)})`);
  console.log(`  brief    ${plan.brief ?? '(none recorded)'}`);
  console.log(`  report   ${plan.report ?? '(none recorded)'}`);
  console.log(`  branch   ${plan.branch} stays exactly where it is @ ${String(plan.tip).slice(0, 8)}; only main gets a new commit`);
  console.log(`  command  git -C ${at} ${args.join(' ')}   (argument array, no shell)`);
  if (dryRun) {
    console.log('\n  (dry run — nothing run, nothing recorded)');
    return { ok: true, why: null, plan, dryRun: true, revertCommit: null };
  }

  const before = git(repoDir, ['rev-parse', 'HEAD']);
  const r = spawnSync('git', ['-C', repoDir, ...args], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    // Best-effort abort so a conflicted revert never leaves main mid-operation; the abort is itself a
    // write, so it goes through the same injected, no-shell spawnSync as the revert it is undoing.
    spawnSync('git', ['-C', repoDir, 'revert', '--abort'], { shell: false, stdio: 'ignore' });
    // The abort only knows about a conflict. When git applied the reversal and then could not COMMIT it
    // (a hook, a signature), there is nothing to abort and the whole reversal is left staged on main.
    // The tree was measured clean a moment ago, so what is staged now is this command's and nobody's work.
    if (dirtyCount(repoDir) !== 0) spawnSync('git', ['-C', repoDir, 'reset', '--merge', String(before)], { shell: false, stdio: 'ignore' });
    const restored = dirtyCount(repoDir) === 0 && git(repoDir, ['rev-parse', 'HEAD']) === before;
    const state = restored ? 'main is back where it was' : `main is NOT back where it was; look at it before anything else: git -C ${at} status`;
    const detail = (r.stderr || r.stdout || String(r.error?.message ?? '')).trim();
    return refuse(`revert of ${plan.merge.slice(0, 12)} in ${plan.repo} failed and was aborted; ${state}.${detail ? ` Git said: ${detail}\n` : ' '}Resolve it by hand: git -C ${at} revert -m 1 ${plan.merge}`);
  }

  const revertCommit = git(repoDir, ['rev-parse', 'HEAD']);
  let line;
  try {
    line = recordRevert(root, { lane: plan.lane, repo: plan.repo, merge: plan.merge, revertCommit, who });
  } catch (e) {
    // Git runs the repository's own commit hooks with no time limit, so the lock can be gone by now
    // (lib/lock.mjs) and the write is refused. The revert is on main all the same, and a second one would
    // find nothing left to reverse, so say what stands and what the ledger is missing.
    const row = ['REVERT', plan.lane, plan.repo, plan.merge, revertCommit, who, new Date().toISOString()].map(cellText).join(' | ');
    const why = /** @type {Error & {code?: string}} */ (new Error(`\n  REVERTED, NOT RECORDED. ${plan.repo}'s main carries ${revertCommit}, which undoes lane ${plan.lane}, and the REVERT record could not be written:\n    ${String(/** @type {any} */ (e)?.message ?? e).split('\n')[0]}\n  Nothing was pushed. Do not revert it again. Until this line is at the end of _handoffs/_lanes/LANES.md, the ledger still says the lane is on main; add it once no other router command is running:\n    ${row}`));
    why.code = 'REVERT_NOT_RECORDED';
    throw why;
  }
  console.log(`\n  reverted as ${String(revertCommit).slice(0, 12)}`);
  console.log(`  REVERT record written:\n    ${line}`);
  if (git(repoDir, ['remote', 'get-url', 'origin']) === null) {
    console.log(`  not pushed: ${plan.repo} has no remote, so this commit on local main is the whole of it.`);
  } else {
    console.log(`  not pushed; the revert is one commit on local main. next: git -C ${at} push origin main:refs/heads/revert-${plan.lane}`);
    console.log(`  then open a pull request from revert-${plan.lane} against main. The lane's own branch does not carry the revert.`);
    // That push sends local main, so whatever else is waiting on it goes along. As of the last fetch.
    const origin = 'refs/remotes/origin/main';
    const waiting = Number(git(repoDir, ['rev-list', '--count', `${origin}..${before}`]) ?? 0);
    if (waiting > 0) {
      console.log(`  NOTE: that push also sends ${waiting} other commit${waiting === 1 ? '' : 's'} on local main that origin/main does not have: git -C ${at} log --oneline origin/main..${String(before).slice(0, 12)}`);
      if (git(repoDir, ['merge-base', '--is-ancestor', plan.merge, origin]) === null) console.log('  The landing is one of them: it was never pushed, so there is nothing on the remote to undo.');
    }
  }
  return { ok: true, why: null, plan, dryRun: false, revertCommit };
}

const ROOT = path.resolve(process.env.PANDORAS_ROOT || process.cwd());

function main() {
  const args = process.argv.slice(2);
  const badArgs = argRefusal(args, { flags: ['--dry-run'] });
  const lane = args.find((a) => !a.startsWith('--')) ?? '';
  const dryRun = args.includes('--dry-run');
  if (badArgs) {
    console.error(`REFUSED: ${badArgs} Nothing was reverted.`);
    console.error('usage: pandoras-router revert <lane> [--dry-run]');
    process.exit(2);
  }
  const result = runRevert({ root: ROOT, lane, dryRun });
  if (!result.ok) {
    console.error(`REFUSED: ${result.why}`);
    process.exit(2);
  }
}

// The real path on both sides: Node resolves a link for import.meta.url and leaves argv[1] as typed, so
// a plain comparison made this file do nothing, and exit 0, when it was run through a linked directory.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  // A LOCK_HELD refusal names the live holder; print that, not a stack that buries it.
  try { main(); } catch (e) { console.error(['LOCK_HELD', 'REVERT_NOT_RECORDED'].includes(e?.code) ? e.message : String(e?.stack ?? e)); process.exit(1); }
}
