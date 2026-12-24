#!/usr/bin/env node
// @ts-check
// lane-land.mjs — land a lane on main as ONE merge commit, and write the LAND record.
//
//   pandoras-router land <lane>             merge, record, print the push/deploy step
//   pandoras-router land <lane> --push      also push main (deploys on `push` repos)
//   pandoras-router land <lane> --dry-run   print the plan and the message, change nothing
//   pandoras-router land <lane> --record <merge sha>
//                                                   the lane was merged by hand already; write the
//                                                   LAND record for that merge without merging again
//
// WHAT IT GUARANTEES, and why each part is there (see lib/land.mjs):
//   - ONE merge commit per lane (--no-ff, always). That commit's second parent is the lane's tip
//     forever, on every clone, so "what did this lane touch" is `git show --stat <merge>` and
//     undoing it is `git revert -m 1 <merge>`.
//   - The message is the audit card: lane, brief, report, branch @ tip, scope, the revert command.
//   - A LAND record in LANES.md: lane, repo, branch, tip, merge, brief, report, ISO. The close
//     reads it, so the in-scope gate walks from the recorded tip instead of reconstructing the
//     boundary from parent order or reflogs.
//   - THE BRANCH IS NEVER MOVED. No fast-forward after the merge, ever. The branch tip is the record.
//   - THE MERGE AND ITS RECORD ARE ONE STEP, taken under the state lock. Two dispatchers landing one
//     lane at the same moment get one merge, one LAND row and one refusal; and a landing that cannot
//     take the lock refuses before it merges. If a merge hook outlasts the lock, the merge stands
//     without its row, and what is printed is the --record command that writes it.
//   - Refusals, not prompts: branchless lane, checkout not on main, dirty main, already contained,
//     does not contain origin/main (fresh-base rule). Each refusal says what to do.
//
// What it does NOT do: deploy serverless functions (a repo whose deploy style is `push+fns` makes
// that the lane's own step, BEFORE the push), or push unless asked. It prints the next command.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readLanes, append, lanesFile } from '../lib/lanes.mjs';
import { git, repoDirFor, isRepo, headSha, branchOf, dirtyCount } from '../lib/gitread.mjs';
import { loadPolicy, repoPolicy } from '../lib/policy.mjs';
import { loadPrefixes, classify } from '../lib/prefixes.mjs';
import { briefMatchesLane, isBranchless } from '../lib/close.mjs';
import { landMessage, landRefusal, recordRefusal, argRefusal, commandPath, pathNotice } from '../lib/land.mjs';
import { withLock } from '../lib/lock.mjs';
import { typed } from '../lib/claims.mjs';

// THE WORKSPACE ROOT is the directory holding `_handoffs/` and your repos. It is NEVER the
// package's own install location, so it comes from $PANDORAS_ROOT or the current directory.
const ROOT = path.resolve(process.env.PANDORAS_ROOT || process.cwd());

function arg(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
}

function findBrief(lane, vocab) {
  const names = fs.readdirSync(path.join(ROOT, '_handoffs')).filter((f) => f.endsWith('.md') && briefMatchesLane(f, lane));
  const live = names.find((f) => classify(f, vocab).routes === 'yes');
  return live ?? names.find((f) => !/^(done|partial|blocked|parked|reconstructed)-/i.test(f)) ?? null;
}

function main() {
  const args = process.argv.slice(2);
  const badArgs = argRefusal(args, { flags: ['--push', '--dry-run'], valued: ['--record'] });
  const lane = args.find((a) => !a.startsWith('--') && a !== arg(args, '--record'));
  const push = args.includes('--push');
  const dry = args.includes('--dry-run');
  const recordSha = arg(args, '--record');
  if (badArgs) {
    console.error(`REFUSED: ${badArgs} Nothing was merged or recorded.`);
    console.error('usage: pandoras-router land <lane> [--push] [--dry-run] [--record <merge sha>]');
    process.exit(2);
  }

  const rec = readLanes(ROOT).find((r) => r.lane === lane);
  if (!rec) {
    console.error(`REFUSED: no OPEN record for lane "${lane}" in _handoffs/_lanes/LANES.md. The router only lands lanes it opened; a lane id is matched exactly, never fuzzily.`);
    process.exit(2);
  }
  const policy = loadPolicy(ROOT);
  const pol = repoPolicy(policy, rec.repo);
  const vocab = loadPrefixes(ROOT);
  const brief = findBrief(lane, vocab);
  const report = rec.report && rec.report !== '-' ? rec.report : null;

  if (isBranchless(rec.branch)) {
    console.error(`REFUSED: ${landRefusal({ branchless: true }).why}`);
    process.exit(2);
  }
  const repoDir = repoDirFor(ROOT, rec.repo);
  if (!isRepo(repoDir)) {
    console.error(`REFUSED: ${rec.repo}'s own checkout is not a git repository at ${path.relative(ROOT, repoDir)}.`);
    process.exit(2);
  }

  const inside = (a, b) => git(repoDir, ['merge-base', '--is-ancestor', a, b]) !== null;
  // `refs/heads/` spelled out: a bare name is looked up among the tags first, and a tag that shares
  // the branch's name would be landed in its place.
  const tip = git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${rec.branch}`]);
  const at = commandPath(repoDir);
  const notice = pathNotice('the repository', repoDir);
  if (notice) console.log(notice);

  // --record: the merge already happened by hand. Verify the sha is a merge on main that contains the
  // branch tip, then write the ledger link. Nothing else is touched.
  if (recordSha) {
    const [merge = recordSha, ...parents] = (git(repoDir, ['rev-list', '--parents', '-n1', recordSha, '--']) ?? '').trim().split(/\s+/).filter(Boolean);
    withLock(ROOT, () => {
      // Full ref names, for the reason given at `tip`. A lane merged on the host is on main once it has
      // been fetched, whether or not anybody has pulled it into the local branch yet.
      const onLocalMain = inside(merge, 'refs/heads/main');
      // Off the LAND rows themselves: the folded lane keeps only its last one, and an earlier merge of
      // another lane is still that lane's. A ledger that is not there yet has no rows.
      const ledger = fs.existsSync(lanesFile(ROOT)) ? fs.readFileSync(lanesFile(ROOT), 'utf8') : '';
      const landed = ledger.split('\n').map((l) => l.split('|').map((c) => c.trim())).filter((c) => c[0] === 'LAND' && c[5] === merge);
      const recordedBy = landed.map((c) => c[1]);
      const refusal = recordRefusal({
        merge, lane, branch: rec.branch, parentCount: parents.length,
        onMain: onLocalMain || inside(merge, 'refs/remotes/origin/main'),
        recorded: recordedBy.includes(lane),
        recordedFor: recordedBy.find((l) => l !== lane) ?? null,
        branchTip: tip,
        tipMergedIn: Boolean(tip) && parents.slice(1).some((p) => inside(tip, p)),
        tipAhead: Boolean(tip) && parents.slice(1).some((p) => inside(p, tip)),
        tipBefore: Boolean(tip) && parents.length > 0 && inside(tip, parents[0]),
      });
      if (!refusal.ok) {
        console.error(`REFUSED: ${refusal.why}`);
        process.exit(2);
      }
      if (!tip) console.log(`  branch ${rec.branch} is gone, so nothing here checked that ${merge.slice(0, 12)} is the merge that landed it.`);
      const fields = ['LAND', lane, rec.repo, rec.branch, parents[1], merge, brief ?? '-', report ?? '-', new Date().toISOString()];
      console.log(dry
        ? `LAND record that would be written (dry run, nothing recorded):\n  ${fields.join(' | ')}`
        : `LAND record written (by hand, --record):\n  ${append(ROOT, fields)}`);
      if (!onLocalMain) console.log(`  local main does not carry ${merge.slice(0, 12)} yet, only origin/main does. Pull before reverting it.`);
    });
    console.log(`  revert:  git -C ${at} revert -m 1 ${merge.slice(0, 12)}`);
    return;
  }

  // A LOCAL-ONLY REPO HAS NO `origin/main`, AND THAT IS NOT THE SAME AS BEING BEHIND ONE.
  // Every ref below used to be the literal string `origin/main`. `git merge-base --is-ancestor
  // origin/main <tip>` on a repo with no remote does not answer "no", it ERRORS, the helper returns
  // null, and the fresh-base check reads that as "the branch does not contain main" — so the lane is
  // refused forever with an instruction (`git merge origin/main`) that also cannot run. Measured
  // on a deliberately remote-less repo — one holding records that must never be pushed anywhere —
  // whose lanes could be opened and never landed. `lane-open.mjs` already resolves the base this
  // way. The remote path is unchanged in every respect when a remote exists.
  const hasOrigin = git(repoDir, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']) !== null;
  const BASE = hasOrigin ? 'origin/main' : 'main';
  if (hasOrigin) git(repoDir, ['fetch', '-q', 'origin']);
  if (!tip) {
    console.error(`REFUSED: branch ${rec.branch} does not exist in ${rec.repo}. Nothing to land; if it was deleted after a hand merge, use --record <merge sha>.`);
    process.exit(2);
  }
  const worktree = commandPath(path.join(ROOT, rec.worktree));
  // Printed straight above a message that sends the reader there, so the path named last is the one it means.
  const worktreeNotice = pathNotice('the lane worktree', path.join(ROOT, rec.worktree));
  const refuseUnless = () => {
    const refusal = landRefusal({ branchless: false, onMain: branchOf(repoDir) === 'main', dirty: dirtyCount(repoDir), alreadyContained: inside(tip, 'main'), containsMain: inside(BASE, tip), repo: rec.repo, branch: rec.branch, worktree, base: BASE });
    if (!refusal.ok) {
      if (worktreeNotice && refusal.why?.includes(worktree)) console.error(worktreeNotice);
      console.error(`REFUSED: ${refusal.why}`);
      process.exit(2);
    }
  };
  refuseUnless();

  // Local main may sit behind origin/main; bring it level first so the merge lands on the real head.
  // ff-only: if local main has unpushed commits of its own, that is a finding, not something to merge over.
  const localMain = headSha(repoDir);
  const originMain = git(repoDir, ['rev-parse', BASE]);
  if (localMain !== originMain) {
    if (!inside('main', BASE)) {
      console.error(`REFUSED: ${rec.repo}'s local main (${localMain.slice(0, 8)}) is not an ancestor of ${BASE} (${originMain.slice(0, 8)}) — it carries unpushed commits of its own. Push or reconcile them first; a landing must sit on the head everyone else sees.`);
      process.exit(2);
    }
  }

  const message = landMessage({ repo: rec.repo, lane, brief, report, branch: rec.branch, tip, scope: rec.scope });
  console.log(`lane-land — ${lane}   (${rec.repo}, branch ${rec.branch} @ ${tip.slice(0, 8)})`);
  console.log(`  brief    ${brief ?? '(none found on the bridge)'}`);
  console.log(`  report   ${report ?? '(none named)'}`);
  console.log(`  deploy   ${pol ? pol.deploy : '(repo not in POLICY)'}`);
  if (!hasOrigin) console.log('  remote   none — this repo is local-only, so the fresh-base check reads local main and nothing is pushed');
  if (localMain !== originMain) console.log(`  main     local ${localMain.slice(0, 8)} is behind ${BASE} ${originMain.slice(0, 8)}; fast-forwarding local main first (main only, never the branch)`);
  console.log('  message:');
  for (const l of message.split('\n')) console.log(`    ${l}`);
  if (dry) {
    console.log('\n  (dry run — nothing merged, nothing recorded, nothing pushed)');
    return;
  }

  const { mergeSha, line } = withLock(ROOT, () => {
    refuseUnless(); // again, now that nobody else can land it: another dispatcher may have, a moment ago
    if (headSha(repoDir) !== localMain) {
      console.error(`REFUSED: ${rec.repo}'s main moved while this was starting, so the checks above no longer describe it. Nothing merged; run it again.`);
      process.exit(2);
    }
    if (localMain !== originMain) {
      const ff = git(repoDir, ['merge', '--ff-only', BASE]);
      if (ff === null) {
        console.error(`REFUSED: could not fast-forward local main onto ${BASE}. Nothing merged.`);
        process.exit(1);
      }
    }
    // The tip that was checked and is about to be recorded, not the branch name: a session still
    // committing to the branch would otherwise put a commit on main that the LAND row never names.
    const merged = spawnSync('git', ['-C', repoDir, 'merge', '--no-ff', '--no-edit', '-m', message, tip], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    if (merged.error || merged.status !== 0) {
      git(repoDir, ['merge', '--abort']);
      const said = (merged.stderr || merged.stdout || String(merged.error?.message ?? '')).trim();
      if (worktreeNotice) console.error(worktreeNotice);
      console.error(`MERGE FAILED and was aborted; ${rec.repo}'s main is back where it was. Git said:\n${said.replace(/^/gm, '    ')}\nIf that is a conflict, the lane did not bring main in cleanly — resolve it IN THE LANE WORKTREE (git -C ${worktree} merge ${BASE}), build green there, then land again.`);
      process.exit(1);
    }
    const sha = headSha(repoDir);
    try {
      return { mergeSha: sha, line: append(ROOT, ['LAND', lane, rec.repo, rec.branch, tip, sha, brief ?? '-', report ?? '-', new Date().toISOString()]) };
    } catch (e) {
      // Git runs the repository's own merge hooks with no time limit, so the lock can be gone by now
      // (lib/lock.mjs) and the write is refused. The merge is not undone, and running this again would
      // only be refused, so say what stands and how to finish it.
      console.error(`\n  MERGED, NOT RECORDED. ${rec.repo}'s main carries this lane as ${sha.slice(0, 12)}, and the LAND record could not be written:\n    ${String(e?.message ?? e).split('\n')[0]}\n  Nothing was pushed. Do not land it again; write the record for the merge that is there:\n    pandoras-router land ${typed(lane)} --record ${sha}`);
      process.exit(1);
    }
  });
  console.log(`\n  merged as ${mergeSha.slice(0, 12)} (merge commit; the branch ${rec.branch} was NOT moved and still points at ${tip.slice(0, 8)})`);
  console.log(`  LAND record written:\n    ${line}`);
  console.log(`  revert:  git -C ${at} revert -m 1 ${mergeSha.slice(0, 12)}`);

  const deploy = pol?.deploy ?? 'unknown';
  if (deploy === 'push+fns') console.log(`  DEPLOY NOTE: ${rec.repo} ships serverless functions separately — run the functions deploy FIRST, then push; check the repo's own deploy notes before deploying.`);
  if (push && !hasOrigin) {
    console.log('  not pushed: this repo has no remote, and creating one is not a landing\'s call.');
  } else if (push) {
    const pushed = git(repoDir, ['push', 'origin', 'main']);
    if (pushed === null) {
      console.error(`  PUSH FAILED. The merge and the LAND record stand; push by hand: git -C ${at} push origin main`);
      process.exit(1);
    }
    console.log(`  pushed origin/main → ${mergeSha.slice(0, 12)}${deploy.startsWith('push') ? ' (this is the deploy on a push repo)' : ''}`);
  } else {
    console.log(hasOrigin
      ? `  not pushed. Next: git -C ${at} push origin main${deploy.startsWith('push') ? '   (this is the deploy)' : ''}`
      : `  not pushed: ${rec.repo} has no remote. Nothing leaves this machine.${deploy === 'cli' ? ' Deploy is the repo\'s own CLI script, never a push.' : ''}`);
  }
}

try { main(); } catch (e) {
  // These refusals name the live holder, or the state file; print that, not a stack that buries it.
  console.error(e?.code === 'LOCK_HELD' || e?.code === 'LOCK_NO_STATE' ? e.message : String(e?.stack ?? e));
  process.exit(1);
}
