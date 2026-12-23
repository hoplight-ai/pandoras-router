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
//
// `--why` is REQUIRED and it is not ceremony. A lane's claim is explained by its brief; a direct
// claim has no brief, so if the line does not carry its own reason then nobody arriving later can
// tell a live writer from a crashed one, and every hand-release becomes a guess.
//
// A DIRECT CLAIM HOLDS THE WHOLE REPO, because it declares no files. That is how the allocator has
// always read one: no lane opens beside it. `take` holds to the same rule from the other side, and is
// refused while any lane or claim that may write is active on the repo, whatever the writer cap says.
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
  cellText,
  typed,
  shellActive,
  CLAIM_ACTIVE_HOURS,
} from '../lib/claims.mjs';
import { readArgs } from '../lib/open.mjs';
import { readLanes } from '../lib/lanes.mjs';
import { withLock } from '../lib/lock.mjs';
import { localDate } from '../lib/naming.mjs';

// THE WORKSPACE ROOT is the directory holding `_handoffs/` and your repos. It is NEVER the
// package's own install location, so it comes from $PANDORAS_ROOT or the current directory.
const ROOT = path.resolve(process.env.PANDORAS_ROOT || process.cwd());

function die(lines) {
  for (const l of lines) console.error(l);
  process.exit(2);
}

/**
 * A session-unique-ish id that is NOT derived from a lane. `dispatch-lane-<lane>` is lane-derived,
 * so two sessions of one lane produce byte-identical lines and no comparison can separate them —
 * measured, and it is the whole subject of Ops-BETA2. This one carries the wall clock, so two
 * direct claims a second apart are already distinguishable, and a number when the same title took
 * another inside one second: a release goes by this id, and must not release both.
 */
function directId(chat, now, rows) {
  const slug = String(chat)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32) || 'dispatch';
  const t = now.toISOString().slice(11, 19).replace(/:/g, '');
  const id = `direct-${slug}-${t}`;
  let n = 1;
  while (rows.some((r) => r.session === (n > 1 ? `${id}-${n}` : id))) n++;
  return n > 1 ? `${id}-${n}` : id;
}

// ------------------------------------------------------------------ take

function take(argv) {
  const args = readArgs(argv, { values: ['--as', '--why', '--id'] });
  const repo = args.positional[0];
  const chat = cellText(args.value['--as']);
  // The reason is written on a comment line, where a `|` is only a character; a line break is not.
  const why = String(args.value['--why'] ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
  const idArg = cellText(args.value['--id']);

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

  // After the three above, which say what a missing --as or --why is for.
  if (args.problem) {
    die(['claim take REFUSED', `  ${args.problem}. Nothing was written.`, '  usage: claim take <repo> --as "<chat title>" --why "<one line>"']);
  }

  // The id comes back inside a command that is printed to be pasted, and quotes do not stop these.
  if (shellActive(idArg)) {
    die([
      'claim take REFUSED',
      '  --id may not contain $ ` " \\ ! a %NAME% or a control character: a shell acts on them even inside quotes, and',
      '  the release command this prints has to be safe to paste. Nothing was written.',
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

    // Only a lane whose OPEN record declared `Touches: none` is known to write nothing here.
    const writesNothing = new Set(readLanes(ROOT).filter((l) => l.status === 'OPEN' && l.declaredNone).map((l) => l.session));
    const overlaps = held.some((h) => !h.session || !writesNothing.has(h.session));

    if (held.length >= rp.writers || overlaps) {
      const lines = held.length >= rp.writers
        ? [
          'claim take REFUSED — the repo is at its writer cap',
          `  ${repo} allows ${rp.writers} writer(s) and ${held.length} active claim(s) hold it now:`,
        ]
        : [
          'claim take REFUSED — a direct claim holds the whole repo, and somebody is writing in it',
          `  ${repo} has room for ${rp.writers} writers, but only for lanes whose declared files do not overlap. A direct`,
          '  claim declares none, so it overlaps every one of these. Write a brief with a `Touches:` line, or wait:',
        ];
      for (const h of held) {
        lines.push(`    "${h.chat}" [${h.session || 'no session field'}] opened ${h.ageH.toFixed(1)}h ago`);
      }
      lines.push('');
      lines.push('  SOMEBODY MAY BE WRITING RIGHT NOW. This tool does not tell you to delete their line,');
      lines.push('  and you should not: a claim is the only thing standing between two sessions and one');
      lines.push('  file. Work a different repo, or ask the holder in session.');
      lines.push('  If one of them is a lane whose session has died, `pandoras-router board` lists it as ORPHANED with the');
      lines.push('  command that closes it, and closing it releases its claim.');
      lines.push(`  A claim older than ${CLAIM_ACTIVE_HOURS}h reads as STALE on the board and stops blocking on its own.`);
      return { refused: lines };
    }

    const session = idArg || directId(chat, now, rows);
    const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z');

    // The comment block is the part that survives. A bare line with no reason is what produced the
    // dead claims this seat hand-releases every board read.
    const preamble = [
      `# HAND-TAKEN ${localDate(now)} by \`claim take\`, NOT a lane-open. There is no brief and no worktree.`,
      `# WHY: ${why}`,
      '# Release it with: pandoras-router claim release --id ' + typed(session),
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
  console.log(`    pandoras-router claim release --id ${typed(session)}`);
}

// ------------------------------------------------------------------ release

function release(argv) {
  const args = readArgs(argv, { values: ['--id'], positionals: 0 });
  const id = cellText(args.value['--id']); // spelled the way `take` wrote it
  if (args.problem && id) die(['claim release REFUSED', `  ${args.problem}. Nothing was released.`]);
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
    // Both spellings: an id with a space in it was written without quotes until they were added.
    const markers = [id, typed(id)].map((x) => `# Release it with: pandoras-router claim release --id ${x}`);
    // Whole lines only: `--id ops` is also how the instruction for a live `--id ops-2` begins.
    const done = `# RELEASED ${localDate(new Date())} by \`claim release --id ${id}\`. Not held any more.`;
    rewriteClaims(ROOT, (text) => ({
      text: text.split('\n').map((l) => (markers.includes(l.trimEnd()) ? done : l)).join('\n'),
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

// ------------------------------------------------------------------ front door

const [verb, ...rest] = process.argv.slice(2);
try {
  if (verb === 'take') take(rest);
  else if (verb === 'release') release(rest);
  else if (verb === 'list') list();
  else {
    console.error('usage: pandoras-router claim <take|release|list> [args]');
    console.error('  take <repo> --as "<chat title>" --why "<one line>"');
    console.error('  release --id <session id>');
    console.error('  list');
    process.exit(verb ? 2 : 0);
  }
} catch (e) {
  // A lock held by a live process past the wait: print the refusal, which names the holder, not a stack.
  if (e?.code === 'LOCK_HELD' || e?.code === 'LOCK_NO_STATE') die([e.message]);
  // The same for a policy file that refuses to load: its message already says which row and why.
  if (/^(policy|md-table): /.test(e?.message)) die([`claim ${verb} REFUSED`, `  ${e.message}`, '  Run: pandoras-router check']);
  throw e;
}
