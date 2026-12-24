#!/usr/bin/env node
// claim-race-test.mjs — the ways two pieces of overlapping work were both let through, or one lane's
// claim or record was lost to another's. Real processes against a throwaway workspace. No network.
//
//   node test/claim-race-test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireLock } from '../src/lib/lock.mjs';
import { readClaims } from '../src/lib/claims.mjs';
import { readLanes, recordOpen } from '../src/lib/lanes.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUTER = path.join(REPO, 'src', 'bin', 'router.mjs');

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

/** Plain directories, not git repositories: nothing but the router's own records separates two opens. */
async function withWorkspace(fn) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-race-'));
  const lanes = path.join(ws, '_handoffs', '_lanes');
  fs.mkdirSync(lanes, { recursive: true });
  for (const f of ['POLICY.md', 'PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(REPO, 'examples', f), path.join(lanes, f));
  for (const repo of ['web', 'api', 'repo-a', 'docs']) fs.mkdirSync(path.join(ws, repo));
  try { return await fn(ws); } finally { fs.rmSync(ws, { recursive: true, force: true }); }
}

function brief(ws, name, repo, touches) {
  fs.writeFileSync(path.join(ws, '_handoffs', name), [
    `# ${name}`, '', '## RUN THIS IN', '', `- **Folder:** \`${repo}\``, `- **Touches:** ${touches}`, '',
  ].join('\n'));
}

const envFor = (ws, env = {}) => ({ ...process.env, PANDORAS_ROOT: ws, ...env });
function cli(ws, args, { env = {}, preload = null } = {}) {
  const script = preload ? [`--import=${pathToFileURL(preload).href}`, path.join(REPO, 'src', 'bin', args[0]), ...args.slice(1)] : [ROUTER, ...args];
  const r = spawnSync(process.execPath, script, { cwd: ws, env: envFor(ws, env), encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const claims = (ws) => readClaims(ws).rows.filter((c) => !c.malformed && !c.stale);
const openRows = (ws) => fs.readFileSync(path.join(ws, '_handoffs', '_lanes', 'LANES.md'), 'utf8').split('\n').filter((l) => l.startsWith('OPEN |'));

async function until(cond, what, ms = 20_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

T('RED-PROOF --queued race: two opens that both override the SAME old claim do not also override each other', async () => {
  await withWorkspace(async (ws) => {
    assert.equal(cli(ws, ['claim', 'take', 'web', '--as', 'Old holder', '--why', 'direct work']).status, 0);
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    brief(ws, 'Web-BETA1-Two.md', 'web', '`src/a.ts`');
    // THE BARRIER: each child marks the moment it first reaches for the lock, which is after its
    // unlocked preview read. This process holds the lock until both have, so both decided on a board
    // that showed only the old claim.
    const preload = path.join(ws, 'barrier.mjs');
    fs.writeFileSync(preload, `
      import fs from 'node:fs';
      const real = fs.openSync;
      fs.openSync = (file, ...rest) => {
        if (String(file).endsWith('.lock')) fs.writeFileSync(process.env.PANDORAS_ROOT + '/at-lock-' + process.pid, '');
        return real.call(fs, file, ...rest);
      };
    `);
    const release = acquireLock(ws);
    const start = (name, chat) => new Promise((resolve) => {
      const c = spawn(process.execPath, [`--import=${pathToFileURL(preload).href}`, path.join(REPO, 'src', 'bin', 'lane-open.mjs'), name, '--chat', chat, '--queued'], { cwd: ws, env: envFor(ws), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { out += d; });
      c.on('close', (status) => resolve({ status, out, chat }));
    });
    const both = [start('Web-ALPHA1-One.md', 'Web ALPHA1'), start('Web-BETA1-Two.md', 'Web BETA1')];
    try {
      await until(() => fs.readdirSync(ws).filter((f) => f.startsWith('at-lock-')).length === 2, 'both opens to reach the lock');
    } finally { release(); }
    const done = await Promise.all(both);
    const won = done.filter((r) => r.status === 0);
    assert.equal(won.length, 1, `one open and one refusal; ${won.length} opened over src/a.ts`);
    const lost = done.find((r) => r.status !== 0);
    assert.ok(lost.out.includes(won[0].chat), `the refusal names the lane that got in first, "${won[0].chat}"`);
    assert.equal(openRows(ws).length, 1);
  });
});

T('RED-PROOF lane id collision: a second brief that derives the id of a lane still running is refused, and the running lane keeps its record', async () => {
  await withWorkspace((ws) => {
    brief(ws, 'Web-FIX1-First.md', 'web', '`src/a.ts`');
    assert.equal(cli(ws, ['open', 'Web-FIX1-First.md', '--chat', 'Web FIX1']).status, 0);
    brief(ws, 'Api-FIX1-Second.md', 'api', '`lib/z.ts`');
    const r = cli(ws, ['open', 'Api-FIX1-Second.md', '--chat', 'Api FIX1']);
    // The ledger folds by lane id and a claim is released by session id, both derived from `fix1`:
    // letting this through replaces the first lane's scope with this one's and makes closing either
    // release both.
    const rec = readLanes(ws).find((l) => l.lane === 'fix1');
    assert.equal(rec.repo, 'web', `the ledger's record of fix1 still belongs to the running lane; it now says ${rec.repo}`);
    assert.deepEqual(rec.scope, ['src/a.ts']);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /lane-open REFUSED[\s\S]*fix1/);
    assert.equal(claims(ws).length, 1);
  });
});

T('a lane id is free again once its lane closed', async () => {
  await withWorkspace((ws) => {
    brief(ws, 'Web-FIX1-First.md', 'web', '`src/a.ts`');
    assert.equal(cli(ws, ['open', 'Web-FIX1-First.md', '--chat', 'Web FIX1']).status, 0);
    assert.equal(cli(ws, ['close', 'fix1', '--apply', '--no-build']).status, 0);
    brief(ws, 'Api-FIX1-Second.md', 'api', '`lib/z.ts`');
    const r = cli(ws, ['open', 'Api-FIX1-Second.md', '--chat', 'Api FIX1', '--queued']);
    assert.equal(r.status, 0, r.out);
  });
});

T('RED-PROOF claim take beside a lane: a direct claim declares no files, so it holds the whole repo and is refused while anyone is writing there', async () => {
  await withWorkspace((ws) => {
    // web allows three writers, so the cap alone does not answer this.
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    assert.equal(cli(ws, ['open', 'Web-ALPHA1-One.md', '--chat', 'Web ALPHA1']).status, 0);
    const r = cli(ws, ['claim', 'take', 'web', '--as', 'Direct', '--why', 'a quick fix']);
    assert.notEqual(r.status, 0, 'the lane holds src/a.ts and the direct claim holds everything: they overlap');
    assert.match(r.out, /REFUSED[\s\S]*Web ALPHA1/, 'refused by name');
    assert.deepEqual(claims(ws).map((c) => c.chat), ['Web ALPHA1']);
  });
});

T('claim take beside a lane that declared `Touches: none` still succeeds: that lane writes nothing', async () => {
  await withWorkspace((ws) => {
    brief(ws, 'Web-READ1-Look.md', 'web', 'none');
    assert.equal(cli(ws, ['open', 'Web-READ1-Look.md', '--chat', 'Web READ1']).status, 0);
    const r = cli(ws, ['claim', 'take', 'web', '--as', 'Direct', '--why', 'a quick fix']);
    assert.equal(r.status, 0, r.out);
  });
});

T('RED-PROOF release: two direct claims taken under one title in one second are two claims, and releasing one leaves the other held', async () => {
  await withWorkspace((ws) => {
    const preload = path.join(ws, 'clock.mjs');
    fs.writeFileSync(preload, `
      const Real = Date; const at = Number(process.env.FIXED_NOW);
      globalThis.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [at])); } static now() { return at; } };
    `);
    const env = { FIXED_NOW: String(Date.now()) };
    for (const repo of ['repo-a', 'docs']) {
      assert.equal(cli(ws, ['claim.mjs', 'take', repo, '--as', 'Ops', '--why', 'direct work'], { preload, env }).status, 0);
    }
    const [first] = claims(ws);
    assert.equal(cli(ws, ['claim', 'release', '--id', first.session]).status, 0);
    assert.deepEqual(claims(ws).map((c) => c.repo), ['docs'], 'the claim on docs was never released');
  });
});

T('RED-PROOF release: the release note is written on the released claim only, never on another whose id starts the same way', async () => {
  await withWorkspace((ws) => {
    assert.equal(cli(ws, ['claim', 'take', 'repo-a', '--as', 'A', '--why', 'x', '--id', 'ops']).status, 0);
    assert.equal(cli(ws, ['claim', 'take', 'docs', '--as', 'B', '--why', 'x', '--id', 'ops-2']).status, 0);
    assert.equal(cli(ws, ['claim', 'release', '--id', 'ops']).status, 0);
    const text = fs.readFileSync(path.join(ws, '_handoffs', '_lanes', 'CLAIMS.md'), 'utf8');
    assert.ok(text.split('\n').includes('# Release it with: pandoras-router claim release --id ops-2'), 'the live claim keeps its own release instruction');
  });
});

T('RED-PROOF ports: a lane opened after an earlier one closed does not get the port a running lane is using', async () => {
  await withWorkspace((ws) => {
    for (const n of ['ALPHA1', 'BETA1', 'GAMMA1']) brief(ws, `Web-${n}-Go.md`, 'web', `\`src/${n}.ts\``);
    assert.equal(cli(ws, ['open', 'Web-ALPHA1-Go.md', '--chat', 'A']).status, 0);
    assert.equal(cli(ws, ['open', 'Web-BETA1-Go.md', '--chat', 'B']).status, 0);
    assert.equal(cli(ws, ['close', 'alpha1', '--apply', '--no-build']).status, 0);
    assert.equal(cli(ws, ['open', 'Web-GAMMA1-Go.md', '--chat', 'C']).status, 0);
    const ports = readLanes(ws).filter((l) => l.status === 'OPEN').map((l) => l.port);
    assert.equal(new Set(ports).size, ports.length, `two open lanes in one repo share a port: ${ports.join(', ')}`);
  });
});

T('RED-PROOF no CLAIMS.md: open and claim refuse by name and write nothing, instead of a stack trace', async () => {
  await withWorkspace((ws) => {
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    fs.rmSync(path.join(ws, '_handoffs', '_lanes', 'CLAIMS.md'));
    for (const args of [['open', 'Web-ALPHA1-One.md', '--chat', 'A'], ['claim', 'take', 'web', '--as', 'A', '--why', 'x']]) {
      const r = cli(ws, args);
      assert.notEqual(r.status, 0);
      assert.doesNotMatch(r.out, /\n\s+at /, `${args[0]} printed a stack trace`);
      assert.match(r.out, /REFUSED[\s\S]*CLAIMS\.md/);
    }
    assert.equal(openRows(ws).length, 0);
  });
});

T('RED-PROOF failed worktree add: when git leaves a checkout behind, the refusal says so rather than "no checkout"', async () => {
  if (process.platform === 'win32') return; // the hook needs a POSIX mode bit
  await withWorkspace((ws) => {
    const repo = path.join(ws, 'web');
    const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    git('config', 'core.hooksPath', path.join(repo, '.git', 'hooks'));
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    const r = cli(ws, ['open', 'Web-ALPHA1-One.md', '--chat', 'A']);
    assert.notEqual(r.status, 0);
    assert.ok(fs.existsSync(path.join(ws, 'web-alpha1')), 'premise: git made the checkout and then failed on the hook');
    assert.doesNotMatch(r.out, /stands with no checkout/, 'the checkout is standing right there');
    assert.match(r.out, /web-alpha1/);
    assert.match(r.out, /pandoras-router close alpha1 --apply/, 'the command it says records the CLOSE has to be the one that writes');
  });
});

T('RED-PROOF a queued open names every live holder it would run beside, because --queued overrides all of them', () => {
  return withWorkspace((ws) => {
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    brief(ws, 'Web-BETA1-Two.md', 'web', '`src/b.ts`');
    assert.equal(cli(ws, ['open', 'Web-ALPHA1-One.md', '--chat', 'First holder']).status, 0);
    assert.equal(cli(ws, ['open', 'Web-BETA1-Two.md', '--chat', 'Second holder']).status, 0);
    brief(ws, 'Web-GAMMA1-Three.md', 'web', '`src`');
    const r = cli(ws, ['open', 'Web-GAMMA1-Three.md', '--chat', 'Third']);
    assert.notEqual(r.status, 0);
    for (const who of ['First holder', 'Second holder']) assert.ok(r.out.includes(who), `the refusal leaves out "${who}": ${r.out.split('\n').slice(0, 3).join(' / ')}`);
  });
});

/** A preload that makes calls on one state file fail with EPERM: call number AT only, or every call of ONLY. */
const FAULTS = `
  import fs from 'node:fs';
  import path from 'node:path';
  const { FAULT_FILE, FAULT_AT, FAULT_ONLY, FAULT_FIRED } = process.env;
  const mark = fs.writeFileSync;
  let calls = 0;
  for (const name of ['existsSync', 'statSync', 'readFileSync', 'writeFileSync', 'renameSync']) {
    const real = fs[name];
    fs[name] = (p, ...rest) => {
      if (!path.basename(String(p)).startsWith(FAULT_FILE)) return real(p, ...rest);
      if (FAULT_ONLY ? name !== FAULT_ONLY : ++calls !== Number(FAULT_AT)) return real(p, ...rest);
      mark(FAULT_FIRED, name);
      if (name === 'existsSync') return false;
      throw Object.assign(new Error('EPERM: simulated sharing violation, ' + name), { code: 'EPERM' });
    };
  }
`;

/** Run one `open` with a fault in it, over a ledger that already has a record in it. Says what is wrong with how it ended. */
function openWithFault(ws, preload, env) {
  brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
  const ledger = path.join(ws, '_handoffs', '_lanes', 'LANES.md');
  recordOpen(ws, { lane: 'old1', repo: 'docs', report: 'r.md', scope: ['a.ts'], session: 'dispatch-lane-old1', stamp: '2026-09-01T00:00:00Z' });
  const before = fs.readFileSync(ledger, 'utf8');
  const fired = path.join(ws, 'fired');
  const args = ['Web-ALPHA1-One.md', '--chat', 'A'];
  const r = cli(ws, ['lane-open.mjs', ...args], { preload, env: { ...env, FAULT_FIRED: fired } });
  const held = claims(ws).length;
  const open = readLanes(ws).filter((l) => l.lane === 'alpha1' && l.status === 'OPEN').length;
  const wrong = [];
  if (/\n\s+at /.test(r.out)) wrong.push('a stack trace');
  if (!fs.readFileSync(ledger, 'utf8').startsWith(before)) wrong.push('the ledger lost what was in it');
  if (r.status === 0 ? !(held === 1 && open === 1) : !(held === 0 && open === 0)) wrong.push(`exit ${r.status} with claims=${held} open=${open}`);
  return { ...r, wrong, retry: () => cli(ws, ['open', ...args]), fired: fs.existsSync(fired) ? fs.readFileSync(fired, 'utf8') : null };
}

async function withFaults(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-fault-'));
  try {
    const preload = path.join(dir, 'fault.mjs');
    fs.writeFileSync(preload, FAULTS);
    return await fn(preload);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

T('RED-PROOF one sharing violation at any call on LANES.md or CLAIMS.md during open: the lane opens whole or nothing is left behind', () => withFaults(async (preload) => {
  const bad = [];
  for (const file of ['LANES.md', 'CLAIMS.md']) {
    let at = 1;
    for (let fired = true; fired && at <= 60; at++) {
      await withWorkspace((ws) => {
        const r = openWithFault(ws, preload, { FAULT_FILE: file, FAULT_AT: String(at) });
        fired = r.fired !== null;
        if (r.wrong.length) bad.push(`${file} call ${at} (${r.fired}): ${r.wrong.join(', ')}`);
      });
    }
    assert.ok(at > 4 && at < 60, `premise: the fault reached several calls on ${file} and then ran past the last one (stopped at ${at})`);
  }
  assert.deepEqual(bad, [], bad.join('; '));
}));

T('RED-PROOF a ledger that cannot be written: open takes its claim back and refuses by name, and the retry opens', () => withFaults(async (preload) => {
  for (const only of ['writeFileSync', 'renameSync']) {
    await withWorkspace((ws) => {
      const r = openWithFault(ws, preload, { FAULT_FILE: 'LANES.md', FAULT_ONLY: only });
      assert.equal(r.fired, only, 'premise: the fault fired');
      assert.notEqual(r.status, 0, only);
      assert.deepEqual(r.wrong, [], `${only}: ${r.wrong.join(', ')}`);
      assert.match(r.out, /REFUSED[\s\S]*LANES\.md[\s\S]*EPERM/, only);
      const again = r.retry();
      assert.equal(again.status, 0, again.out);
    });
  }
}));

T('RED-PROOF one failed look at LANES.md or CLAIMS.md during close: a recorded CLOSE never leaves the claim held', () => withFaults(async (preload) => {
  const bad = [];
  for (const file of ['LANES.md', 'CLAIMS.md']) {
    let at = 1;
    for (let fired = true; fired && at <= 60; at++) {
      await withWorkspace((ws) => {
        brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
        assert.equal(cli(ws, ['open', 'Web-ALPHA1-One.md', '--chat', 'A']).status, 0);
        const mark = path.join(ws, 'fired');
        const r = cli(ws, ['close.mjs', 'alpha1', '--apply', '--no-build'], { preload, env: { FAULT_FILE: file, FAULT_AT: String(at), FAULT_FIRED: mark } });
        fired = fs.existsSync(mark);
        const closed = Boolean(readLanes(ws).find((l) => l.lane === 'alpha1').closed);
        const held = claims(ws).length > 0;
        if (closed === held || /\n\s+at /.test(r.out)) bad.push(`${file} call ${at} (${fired ? fs.readFileSync(mark, 'utf8') : 'none'}): closed=${closed} and claim held=${held}, exit ${r.status}`);
      });
    }
    assert.ok(at > 3 && at < 60, `premise: the fault reached several calls on ${file} and then ran past the last one (stopped at ${at})`);
  }
  assert.deepEqual(bad, [], bad.join('; '));
}));

T('RED-PROOF a ledger or claims file that cannot be read at all: every command says which file, never a stack trace', async () => {
  const bad = [];
  for (const file of ['LANES.md', 'CLAIMS.md']) {
    for (const args of [['board'], ['alloc'], ['open', 'Web-ALPHA1-One.md', '--chat', 'A'], ['close', 'alpha1'], ['close', 'alpha1', '--apply'], ['land', 'alpha1'], ['revert', 'alpha1'], ['check'], ['claim', 'take', 'web', '--as', 'A', '--why', 'x']]) {
      await withWorkspace((ws) => {
        brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
        if (args[0] !== 'open') assert.equal(cli(ws, ['open', 'Web-ALPHA1-One.md', '--chat', 'A']).status, 0);
        const at = path.join(ws, '_handoffs', '_lanes', file);
        fs.rmSync(at);
        fs.mkdirSync(at); // a directory of that name reads as an error on every platform, for any user
        const r = cli(ws, args);
        // land and revert never read the claims, and a close that writes nothing does not either.
        const reads = file === 'LANES.md' || !(['land', 'revert'].includes(args[0]) || (args[0] === 'close' && args.length === 2));
        if (/\n\s+at /.test(r.out)) bad.push(`${args.join(' ')} with no readable ${file}: a stack trace`);
        else if (reads && (r.status === 0 || !r.out.includes(file))) bad.push(`${args.join(' ')} with no readable ${file}: exit ${r.status}, ${r.out.trim().split('\n').at(-1)}`);
      });
    }
  }
  assert.deepEqual(bad, [], bad.join('; '));
});

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { await t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
console.log('');
console.log(`CLAIM RACE ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${tests.filter((t) => t.name.startsWith('RED-PROOF')).length} of them are RED-PROOF: each was watched failing before its fix.`);
if (fails.length) throw new Error(`claim-race-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
