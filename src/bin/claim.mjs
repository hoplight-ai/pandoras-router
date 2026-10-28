#!/usr/bin/env node
// @ts-check
// claim.mjs — take and release a claim WITHOUT opening a lane.
//
// WHY THIS EXISTS. Every claim in CLAIMS.md was written by `lane-open`, which means a dispatch that
// finds unbriefed work and just does it never passes through the code that writes a claim. The claim
// is skipped by construction, not by forgetfulness, and no reminder in a governing file can fix a
// path that is never executed.
//
// The receipt: one dispatcher wrote to three repos in an 18-minute window while holding no line in
// the claims file. A sweep found the gap a minute before it closed and was right about it. Nothing
// collided, because the board's 60-minute fresh-commit heuristic happened to cover a window that
// took 18 — luck of timing, not a guard. The fix is a claim helper that does not require a lane,
// rather than another prose reminder nobody executes.
//
//   pandoras-router claim take <repo> --as "<session title>" --why "<one line>"
//   pandoras-router claim release --id <session id>
//   pandoras-router claim list
//   pandoras-router claim channel <repo>                    the repo's shared claims channel
//   pandoras-router claim channel-release <repo> --id <id>  delete one row there (yours, or an expired one)
//   pandoras-router claim channel-init <repo>               create the channel branch with no rows
//
// `--why` is REQUIRED and it is not ceremony. A lane's claim is explained by its brief; a direct
// claim has no brief, so if the line does not carry its own reason then nobody arriving later can
// tell a live writer from a crashed one, and every hand-release becomes a guess.
//
// WHAT THIS DELIBERATELY DOES NOT DO: it never offers to delete somebody else's claim line. A
// refusal that hands you a removal remedy is the defect Ops-BETA2 exists to fix; building a second
// copy of it here would be building the bug on purpose.

import path from 'node:path';
import { loadPolicy, repoPolicy } from '../lib/policy.mjs';
import {
  readClaims,
  activeWriters,
  activeSweeps,
  appendToClaims,
  rewriteClaims,
  releaseClaim,
  CLAIM_ACTIVE_HOURS,
} from '../lib/claims.mjs';
import { withLock } from '../lib/lock.mjs';
import { localDate } from '../lib/naming.mjs';
import { readChannel, releaseChannelClaim, writeChannel, DEPLOY_OFF_FILES } from '../lib/channel-git.mjs';
import { parseChannel, renderChannel } from '../lib/channel.mjs';
import { SELF_BUILDER } from '../lib/alloc.mjs';
import { repoDirFor } from '../lib/gitread.mjs';

// THE WORKSPACE ROOT is the directory holding `_handoffs/` and your repos. It is NEVER the
// package's own install location, so it comes from $PANDORAS_ROOT or the current directory.
const ROOT = path.resolve(process.env.PANDORAS_ROOT || process.cwd());

function arg(args, name, dflt = null) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt;
}

function die(lines) {
  for (const l of lines) console.error(l);
  process.exit(2);
}

/**
 * A session-unique-ish id that is NOT derived from a lane. `dispatch-lane-<lane>` is lane-derived,
 * so two sessions of one lane produce byte-identical lines and no comparison can separate them —
 * measured, and it is the whole subject of Ops-BETA2. This one carries the wall clock, so two
 * direct claims a second apart are already distinguishable.
 */
function directId(chat, now) {
  const slug = String(chat)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32) || 'dispatch';
  const t = now.toISOString().slice(11, 19).replace(/:/g, '');
  return `direct-${slug}-${t}`;
}

// ------------------------------------------------------------------ take

function take(args) {
  const repo = args.find((a) => !a.startsWith('--'));
  const chat = arg(args, '--as');
  const why = arg(args, '--why');
  const idArg = arg(args, '--id');

  if (!repo) die(['claim take REFUSED', '  no repo named.', '  usage: claim take <repo> --as "<chat title>" --why "<one line>"']);
  if (!chat) die(['claim take REFUSED', '  --as is required: the board prints this so a human knows who to ask.']);
  if (!why) {
    die([
      'claim take REFUSED',
      '  --why is required, and it is not ceremony.',
      '  A lane claim is explained by its brief. A direct claim has no brief, so without a reason',
      '  on the line nobody arriving later can tell a live writer from a crashed one, and every',
      '  hand-release becomes a guess.',
      '  usage: claim take <repo> --as "<chat title>" --why "<one line>"',
    ]);
  }

  const policy = loadPolicy(ROOT);
  const rp = repoPolicy(policy, repo);
  if (!rp) {
    die([
      'claim take REFUSED — NO-POLICY',
      `  "${repo}" has no row in _handoffs/_lanes/POLICY.md.`,
      '  A repo that is not in the repos table routes nothing, and this refuses rather than guess',
      '  at its writer cap. Add the row first.',
      `  known: ${[...policy.repos.keys()].join(', ')}`,
    ]);
  }

  // THE CAP CHECK AND THE WRITE ARE ONE LOCKED SECTION (CONC1, 2026-09-14). They were a read, a
  // decision and a write with nothing between them, so two takes at the same instant each counted
  // zero holders and both wrote: two writers on a writers:1 repo, measured by concurrency-test.mjs.
  // The refusal is built inside the section and printed outside it, so nothing exits holding the lock.
  const taken = withLock(ROOT, () => {
    const now = new Date();
    const { rows } = readClaims(ROOT, now.getTime());
    const held = activeWriters(rows, repo);

    if (held.length >= rp.writers) {
      const lines = [
        'claim take REFUSED — the repo is at its writer cap',
        `  ${repo} allows ${rp.writers} writer(s) and ${held.length} active claim(s) hold it now:`,
      ];
      for (const h of held) {
        lines.push(`    "${h.chat}" [${h.session || 'no session field'}] opened ${h.ageH.toFixed(1)}h ago`);
      }
      lines.push('');
      lines.push('  SOMEBODY MAY BE WRITING RIGHT NOW. This tool does not tell you to delete their line,');
      lines.push('  and you should not: a claim is the only thing standing between two sessions and one');
      lines.push('  file. Work a different repo, or ask the holder in session.');
      lines.push(`  A claim older than ${CLAIM_ACTIVE_HOURS}h reads as STALE on the board and stops blocking on its own.`);
      return { refused: lines };
    }

    const session = idArg ?? directId(chat, now);
    const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z');

    // The comment block is the part that survives. A bare line with no reason is what produced the
    // dead claims this seat hand-releases every board read.
    const preamble = [
      `# HAND-TAKEN ${localDate(now)} by \`claim take\`, NOT a lane-open. There is no brief and no worktree.`,
      `# WHY: ${why}`,
      '# Release it with: pandoras-router claim release --id ' + session,
    ].join('\n');

    const line = `${repo} | ${chat} | ${stamp} | ${session}`;
    appendToClaims(ROOT, `${preamble}\n${line}`);
    return { line, session, sweeps: activeSweeps(rows, repo) };
  });
  if (taken.refused) die(taken.refused);
  const { line, session } = taken;

  for (const s of taken.sweeps) {
    console.log(`note: a declared sweep "${s.sweep}" is active on ${s.repo} — not a writer, not blocking.`);
  }

  console.log('claim TAKEN');
  console.log(`  ${line}`);
  console.log(`  why: ${why}`);
  console.log('');
  console.log('  Release it on stop clean. A claim you forget is a repo nobody else can fire:');
  console.log(`    pandoras-router claim release --id ${session}`);
}

// ------------------------------------------------------------------ release

function release(args) {
  const id = arg(args, '--id');
  if (!id) die(['claim release REFUSED', '  --id is required.', '  usage: claim release --id <session id>']);

  // The release and the marker rewrite below are one locked section, so no take or open can land
  // between them and have its line rewritten from a copy read before it existed.
  const removed = withLock(ROOT, () => {
    const out = releaseClaim(ROOT, id);

    // The claim's own preamble carries a "Release it with: ... --id <id>" line. Left standing after the
    // release it reads as a live instruction for a claim that no longer exists, which is exactly the
    // kind of stale advice this seat spends its board reads cleaning up. The house convention in this
    // file is that a released block STAYS as history and gains a RELEASED line, so do that: rewrite the
    // instruction in place rather than deleting the block.
    const marker = `# Release it with: pandoras-router claim release --id ${id}`;
    rewriteClaims(ROOT, (text) => ({
      text: text.includes(marker)
        ? text.split(marker).join(`# RELEASED ${localDate(new Date())} by \`claim release --id ${id}\`. Not held any more.`)
        : text,
    }));
    return out;
  });

  if (!removed.length) {
    console.log(`no claim line carries the 4th field "${id}" — nothing removed.`);
    console.log('This is not an error. It is what you see when it was already released.');
    process.exit(0);
  }
  console.log('claim RELEASED');
  for (const r of removed) console.log(`  ${r}`);
  console.log('');
  console.log('  The bridge is not under version control, so the line above IS the undo.');
  console.log('  Paste it back into _handoffs/_lanes/CLAIMS.md if this was wrong.');
}

// ------------------------------------------------------------------ list

function list() {
  const now = Date.now();
  const { rows } = readClaims(ROOT, now);
  const live = rows.filter((r) => !r.malformed && !r.stale);
  if (!live.length) {
    console.log('no active claims.');
    return;
  }
  console.log(`ACTIVE CLAIMS  ${live.length}`);
  for (const c of live) {
    const kind = c.isSweep ? `sweep:${c.sweep}` : c.session || 'NO SESSION FIELD';
    console.log(`  ${c.repo.padEnd(26)} ${c.ageH.toFixed(1)}h  ${kind}`);
    console.log(`  ${''.padEnd(26)} "${c.chat}"`);
  }
  const stale = rows.filter((r) => !r.malformed && r.stale);
  if (stale.length) console.log(`\n${stale.length} stale claim(s) past ${CLAIM_ACTIVE_HOURS}h — flagged, never blocking.`);
}

// ------------------------------------------------------------------ the shared channel

/** @param {string|undefined} repo */
function channelOf(repo) {
  const rp = repo ? repoPolicy(loadPolicy(ROOT), repo) : null;
  if (!rp?.channel) die([`"${repo ?? ''}" has no claims channel: the policy's channels table names none for it.`]);
  return { channel: rp.channel, dir: repoDirFor(ROOT, String(repo)) };
}

/** @param {string[]} args */
function channelList(args) {
  const repo = args.find((a) => !a.startsWith('--'));
  const { channel, dir } = channelOf(repo);
  const where = `${channel.remote}/${channel.branch}:${channel.file}`;
  const r = readChannel(dir, { ...channel, fetch: !args.includes('--no-fetch') });
  if (!r.ok) die([`channel ${repo}: UNREADABLE — ${r.error}`]);
  if (r.missing) {
    console.log(`channel ${repo}: ${where} does not exist yet. No builder has claimed anything.`);
    return;
  }
  const own = new Set(readClaims(ROOT).rows.filter((c) => !c.malformed && !c.stale).map((c) => c.session));
  for (const l of renderChannel(parseChannel(r.text).rows, { repo: String(repo), where, ownIds: own, self: SELF_BUILDER })) console.log(l);
}

/** @param {string[]} args */
function channelRelease(args) {
  const repo = args.find((a) => !a.startsWith('--'));
  const id = arg(args, '--id');
  if (!id) die(['claim channel-release REFUSED', '  --id is required.']);
  const { channel, dir } = channelOf(repo);
  const rel = releaseChannelClaim(dir, channel, { repo: String(repo), id, by: 'claim channel-release' });
  if (!rel.ok) die([`channel ${repo}: NOT released — ${rel.error}`]);
  if (!(rel.removed ?? []).length) console.log(`channel ${repo}: no row "${id}" — nothing removed (it was already released).`);
  for (const r of rel.removed ?? []) console.log(`channel ${repo}: released. The row was (paste it back to undo):\n  ${r}`);
}

/** @param {string[]} args */
function channelInit(args) {
  const repo = args.find((a) => !a.startsWith('--'));
  const { channel, dir } = channelOf(repo);
  const r = writeChannel(dir, { ...channel, repo: String(repo), initFiles: DEPLOY_OFF_FILES, message: `claims channel for ${repo}: no rows`, transform: (text) => ({ text }) });
  if (!r.ok) die([`channel ${repo}: could not create — ${r.error}`]);
  console.log(r.created ? `channel ${repo}: created ${channel.remote}/${channel.branch}, commit ${r.commit}` : `channel ${repo}: already exists, nothing written.`);
}

// ------------------------------------------------------------------ front door

const [verb, ...rest] = process.argv.slice(2);
try {
  if (verb === 'take') take(rest);
  else if (verb === 'release') release(rest);
  else if (verb === 'list') list();
  else if (verb === 'channel') channelList(rest);
  else if (verb === 'channel-release') channelRelease(rest);
  else if (verb === 'channel-init') channelInit(rest);
  else {
    console.error('usage: pandoras-router claim <take|release|list|channel|channel-release|channel-init> [args]');
    console.error('  take <repo> --as "<chat title>" --why "<one line>"');
    console.error('  release --id <session id>');
    console.error('  list');
    process.exit(verb ? 2 : 0);
  }
} catch (e) {
  // A lock held by a live process past the wait: print the refusal, which names the holder, not a stack.
  if (e?.code === 'LOCK_HELD' || e?.code === 'LOCK_NO_STATE') die([e.message]);
  throw e;
}
