#!/usr/bin/env node
// lock-ownership-test.mjs — what happens to a process that LOSES the state lock. No network.
//
//   node test/lock-ownership-test.mjs
//
// lib/lock.mjs breaks a lock older than its stale bound whoever holds it. The holder can be alive:
// a laptop that slept, a suspended process. `writeStateFile` promises to refuse unless this process
// holds the lock, and it answered that from memory, so a holder that woke up after losing the lock
// wrote on top of whoever had taken it. Two writers, both told they were alone.
//
// Nothing here waits on luck. The late holder is a real process parked on a go-file with its clock
// set back; the windows inside acquireLock are opened by wrapping one fs call.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as lock from '../src/lib/lock.mjs';
import { appendClaim, readClaims } from '../src/lib/claims.mjs';
import { readLanes } from '../src/lib/lanes.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = (...p) => JSON.stringify(pathToFileURL(path.join(REPO, ...p)).href);

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

async function withWorkspace(fn) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-lock-'));
  const lanes = path.join(ws, '_handoffs', '_lanes');
  fs.mkdirSync(lanes, { recursive: true });
  for (const f of ['CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(REPO, 'examples', f), path.join(lanes, f));
  try { return await fn(ws); } finally { fs.rmSync(ws, { recursive: true, force: true }); }
}

async function until(cond, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Swap one fs function for the length of `fn`. lock.mjs calls through the same `fs` object. */
function patched(name, make, fn) {
  const original = fs[name];
  fs[name] = make(original);
  try { return fn(); } finally { fs[name] = original; }
}

const refusalOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };

T('RED-PROOF lost lock: a live holder whose lock was broken by age writes nothing when it wakes, so two processes never both record a claim', async () => {
  await withWorkspace(async (ws) => {
    // The child takes the lock with its clock ten minutes back, which is exactly what the lock file
    // of a process suspended for ten minutes looks like to everybody else.
    const script = `
      import fs from 'node:fs';
      const Real = Date;
      globalThis.Date = class extends Real {
        constructor(...a) { super(...(a.length ? a : [Real.now() - 600_000])); }
      };
      const { withLock } = await import(${url('src', 'lib', 'lock.mjs')});
      const { appendClaim } = await import(${url('src', 'lib', 'claims.mjs')});
      const ws = process.argv[1];
      withLock(ws, () => {
        fs.writeFileSync(ws + '/holding', '');
        const end = Real.now() + 15_000;
        while (!fs.existsSync(ws + '/go') && Real.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        appendClaim(ws, { repo: 'web', chat: 'Late holder', stamp: new Real().toISOString(), session: 'late' });
      });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, '--', ws], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((r) => child.on('close', (status) => r(status)));
    await until(() => fs.existsSync(path.join(ws, 'holding')), 'the child to hold the lock');

    const printed = [];
    const release = lock.acquireLock(ws, { log: (l) => printed.push(l) });
    assert.equal(printed.length, 1, 'premise: the old lock was broken by age');
    appendClaim(ws, { repo: 'web', chat: 'New holder', stamp: new Date().toISOString(), session: 'new' });
    fs.writeFileSync(path.join(ws, 'go'), '');
    const status = await exited;

    const holders = readClaims(ws).rows.map((r) => r.chat);
    assert.deepEqual(holders, ['New holder'], `only the process that holds the lock may write; claims on disk: ${holders.join(', ')}`);
    assert.notEqual(status, 0, 'the late holder hears about it');
    assert.match(stderr, /REFUSED/, 'as a named refusal');
    assert.ok(fs.existsSync(lock.lockPath(ws)), 'and its exit did not drop the lock it no longer owns');
    release();
  });
});

T('RED-PROOF lost at birth: a lock replaced before the create finished is not reported as held', async () => {
  await withWorkspace((ws) => {
    const other = JSON.stringify({ pid: 1, host: 'some-other-host', at: new Date().toISOString(), by: 'claim.mjs', nonce: 'theirs' });
    const err = patched('closeSync', (real) => {
      let once = true;
      return (fd) => {
        real.call(fs, fd);
        if (once) { once = false; fs.writeFileSync(lock.lockPath(ws), other); }
      };
    }, () => refusalOf(() => lock.withLock(ws, () => { throw new Error('ran without the lock'); }, { waitMs: 150, log: () => {} })));
    assert.equal(err?.code, 'LOCK_HELD', `expected a refusal, got: ${err?.message}`);
    assert.match(err.message, /some-other-host/, 'naming whoever does hold it');
  });
});

T('RED-PROOF break guard: a sharing violation on .lock.break is contention, not a crash, exactly as it is on .lock', async () => {
  await withWorkspace((ws) => {
    const old = new Date(Date.now() - 2 * lock.STALE_MS).toISOString();
    fs.writeFileSync(lock.lockPath(ws), JSON.stringify({ pid: 1, host: 'some-other-host', at: old, by: 'x', nonce: 'x' }));
    let faults = 0;
    const out = patched('openSync', (real) => (file, ...rest) => {
      if (String(file).endsWith('.lock.break') && faults === 0) {
        faults++;
        throw Object.assign(new Error('EPERM: simulated sharing violation'), { code: 'EPERM' });
      }
      return real.call(fs, file, ...rest);
    }, () => lock.withLock(ws, () => 'ran', { waitMs: 3000, log: () => {} }));
    assert.equal(faults, 1, 'premise: the fault fired');
    assert.equal(out, 'ran');
  });
});

T('RED-PROOF unwritable state directory: the refusal names the real error and does not invent a live holder', async () => {
  await withWorkspace((ws) => {
    const err = patched('openSync', (real) => (file, ...rest) => {
      if (String(file).endsWith('.lock')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return real.call(fs, file, ...rest);
    }, () => refusalOf(() => lock.withLock(ws, () => 'ran', { waitMs: 50, log: () => {} })));
    assert.ok(err, 'refused');
    assert.match(err.message, /EACCES/, `the refusal must name the cause; it said: ${err.message.split('\n')[0]}`);
    assert.doesNotMatch(err.message, /ALIVE/, 'nobody holds this lock, so nobody is alive to wait for');
  });
});

T('RED-PROOF unreadable is not lost: one sharing violation at any read of the lock during `open` still opens the lane whole', async () => {
  // Windows answers EBUSY/EPERM/EACCES for a moment when a waiter or a scanner has the lock file open.
  // The fault goes on the Nth read of the lock file, for every N the command gets to.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-fault-'));
  try {
    const preload = path.join(dir, 'fault.mjs');
    fs.writeFileSync(preload, `
      import fs from 'node:fs';
      const real = fs.readFileSync;
      let reads = 0;
      fs.readFileSync = (file, ...rest) => {
        if (String(file).endsWith('.lock') && ++reads === Number(process.env.FAULT_AT)) {
          fs.writeFileSync(process.env.FAULT_FIRED, '');
          throw Object.assign(new Error('EBUSY: simulated sharing violation'), { code: 'EBUSY' });
        }
        return real(file, ...rest);
      };
    `);
    const broken = [];
    let at = 1;
    for (; at <= 50; at++) {
      const fired = path.join(dir, `fired-${at}`);
      await withWorkspace((ws) => {
        for (const f of ['POLICY.md', 'PREFIXES.md']) fs.copyFileSync(path.join(REPO, 'examples', f), path.join(ws, '_handoffs', '_lanes', f));
        fs.mkdirSync(path.join(ws, 'web'));
        fs.writeFileSync(path.join(ws, '_handoffs', 'Web-ALPHA1-One.md'), '# One\n\n## RUN THIS IN\n\n- **Folder:** `web`\n- **Touches:** `src/a.ts`\n');
        const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, path.join(REPO, 'src', 'bin', 'lane-open.mjs'), 'Web-ALPHA1-One.md', '--chat', 'A'], {
          cwd: ws, encoding: 'utf8', env: { ...process.env, PANDORAS_ROOT: ws, FAULT_AT: String(at), FAULT_FIRED: fired },
        });
        const claims = readClaims(ws).rows.length;
        const open = readLanes(ws).length;
        const left = fs.existsSync(lock.lockPath(ws));
        if (r.status !== 0 || claims !== 1 || open !== 1 || left) broken.push(`read ${at}: exit ${r.status}, claims=${claims}, open=${open}${left ? ', lock left behind' : ''}`);
      });
      if (!fs.existsSync(fired)) break;
    }
    assert.ok(at > 3 && at < 50, `premise: the fault reached several reads and then ran past the last one (stopped at ${at})`);
    assert.deepEqual(broken, [], `a lock this process still holds was treated as lost: ${broken.join('; ')}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

T('RED-PROOF unreadable for good: the write is refused by its own cause, not as a lock that was broken', async () => {
  await withWorkspace((ws) => {
    const release = lock.acquireLock(ws);
    const err = patched('readFileSync', (real) => (file, ...rest) => {
      if (String(file).endsWith('.lock')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return real.call(fs, file, ...rest);
    }, () => refusalOf(() => appendClaim(ws, { repo: 'web', chat: 'A', stamp: new Date().toISOString(), session: 'a' })));
    release();
    assert.equal(err?.code, 'LOCK_HELD');
    assert.match(err.message, /EACCES/, `the refusal must name the cause; it said: ${err.message.split('\n')[0]}`);
    assert.doesNotMatch(err.message, /has since lost it|now free/, 'nothing says this lock was lost');
    assert.deepEqual(readClaims(ws).rows, [], 'and nothing was written');
  });
});

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { await t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
console.log('');
console.log(`LOCK OWNERSHIP ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${tests.filter((t) => t.name.startsWith('RED-PROOF')).length} of them are RED-PROOF: each was watched failing against the lock as it stood.`);
if (fails.length) throw new Error(`lock-ownership-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
