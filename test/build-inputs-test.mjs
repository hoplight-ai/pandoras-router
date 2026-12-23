// build-inputs-test.mjs: what the build gate says when its inputs are broken rather than absent.
//
// WHY. `n/a` is a pass, and it means "there is no build here, so nothing was left unmeasured". Two
// broken checkouts used to read the same way: a package.json that does not parse (a merge conflict
// left in it is the common one), and a lane worktree that is no longer on disk. Neither was built,
// and the close graded both green. The rest of this file is the time limit and the PATH lookup, fed
// the values somebody would really type and the PATH a Node script runner really sets.
//
// The first section is end to end: a throwaway workspace, a real git repository, and the close run
// as a child process with a fake npm that would answer 0. Nothing here touches the network.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPlan, runBuild, buildTimeoutFrom, BUILD_TIMEOUT_MS } from '../src/lib/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES = path.join(HERE, '..', 'examples');
const CLOSE = path.join(HERE, '..', 'src', 'bin', 'close.mjs');
const LANE = 'inputs1probe';
const BRANCH = 'lane-inputs1probe';

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- fixtures

const removeTemp = (dir) => {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* left for the OS temp cleaner */ }
};
async function withTemp(fn) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-build-in-')));
  try { await fn(dir); } finally { removeTemp(dir); }
}
const g = (dir, args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** A `web` repo with a landed lane branch in its own worktree, whose package.json reads `pkgText`. */
function laneWorkspace(ws, pkgText) {
  const lanes = path.join(ws, '_handoffs', '_lanes');
  fs.mkdirSync(lanes, { recursive: true });
  for (const f of ['PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(EXAMPLES, f), path.join(lanes, f));
  fs.writeFileSync(path.join(lanes, 'POLICY.md'), '<!-- table: repos -->\n\n| repo | tier | writers | dispatch | port | deploy | verify | url |\n|---|---|---|---|---|---|---|---|\n| web | 1 | 1 | anyone | - | none | none | - |\n');
  const web = path.join(ws, 'web');
  const lane = path.join(ws, 'web-lane');
  fs.mkdirSync(web);
  g(web, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(web, 'package.json'), JSON.stringify({ name: 'web', private: true, scripts: { build: 'the fake npm answers' } }));
  fs.writeFileSync(path.join(web, '.gitignore'), 'node_modules\n');
  g(web, ['add', '-A']);
  g(web, ['commit', '-q', '-m', 'base']);
  const base = g(web, ['rev-parse', 'HEAD']);
  g(web, ['worktree', 'add', '-q', '-b', BRANCH, lane]);
  fs.writeFileSync(path.join(lane, 'package.json'), pkgText);
  g(lane, ['add', '-A']);
  g(lane, ['commit', '-q', '-m', 'the lane']);
  g(web, ['merge', '-q', '--ff-only', BRANCH]);
  fs.mkdirSync(path.join(lane, 'node_modules'));
  const npm = path.join(ws, 'fake-npm.cjs');
  fs.writeFileSync(npm, 'process.exit(0);\n');
  fs.appendFileSync(path.join(lanes, 'LANES.md'), `OPEN | ${LANE} | web | ${BRANCH} | web-lane | - | - | . | test-session | 2026-09-14T00:00:00.000Z | ${base}\n`);
  return { lane, npm };
}

/** Run the close, measure only, and read the green row and the STATUS it printed. */
function close(ws, npm) {
  const r = spawnSync(process.execPath, [CLOSE, LANE], { cwd: ws, encoding: 'utf8', timeout: 60_000, env: { ...process.env, PANDORAS_ROOT: ws, npm_execpath: npm } });
  const m = /^\s+green\s+(\S+)\s+(.*)$/m.exec(r.stdout);
  assert.ok(m, `the close printed no green row: ${r.stderr.split('\n')[0] || r.stdout.slice(0, 200)}`);
  return { green: m[1], note: m[2], status: /^\s+STATUS\s+(\S+)/m.exec(r.stdout)?.[1] };
}

// ---------------------------------------------------------------- broken is not absent

const CONFLICTED = '<<<<<<< HEAD\n{ "name": "web", "scripts": { "build": "x" } }\n=======\n{ "name": "web" }\n>>>>>>> lane\n';

T('RED-PROOF a package.json with a merge conflict left in it is never green: the close does not say DONE over a build nobody ran', async () => {
  await withTemp((ws) => {
    const { npm } = laneWorkspace(ws, CONFLICTED);
    const r = close(ws, npm);
    assert.equal(r.green, 'skip', `green graded ${r.green}: ${r.note}`);
    assert.match(r.note, /package\.json/);
    assert.equal(r.status, 'PARTIAL');
  });
});

T('RED-PROOF a lane whose worktree is gone from disk is never green: nothing was built', async () => {
  await withTemp((ws) => {
    const { npm, lane } = laneWorkspace(ws, JSON.stringify({ name: 'web', version: '1.0.1', scripts: { build: 'x' } }));
    fs.rmSync(lane, { recursive: true, force: true });
    const r = close(ws, npm);
    assert.equal(r.green, 'skip', `green graded ${r.green}: ${r.note}`);
    assert.match(r.note, /web-lane/);
    assert.equal(r.status, 'PARTIAL');
  });
});

const BUILDS = JSON.stringify({ name: 'web', version: '1.0.1', scripts: { build: 'x' } });

/** Ways a tracked package.json stops being a file in the checkout. Each gets the file's path. */
const LOST = {
  'was deleted': () => {},
  'is a directory': (file) => fs.mkdirSync(file),
  'is a link to nothing': (file) => fs.symlinkSync('nowhere.json', file),
};
for (const [how, damage] of Object.entries(LOST)) {
  T(`RED-PROOF a checkout whose package.json ${how}, while the branch still tracks one, is never green`, async () => {
    await withTemp((ws) => {
      const { npm, lane } = laneWorkspace(ws, BUILDS);
      const file = path.join(lane, 'package.json');
      fs.rmSync(file);
      try { damage(file); } catch (e) {
        if (process.platform === 'win32' && e.code === 'EPERM') return; // a file link needs a privilege there
        throw e;
      }
      const r = close(ws, npm);
      assert.equal(r.green, 'skip', `green graded ${r.green}: ${r.note}`);
      assert.match(r.note, /package\.json/);
      assert.equal(r.status, 'PARTIAL');
    });
  });
}

T('a lane that removed its package.json on purpose has no build, and the close still says n/a', async () => {
  await withTemp((ws) => {
    const { npm, lane } = laneWorkspace(ws, BUILDS);
    g(lane, ['rm', '-q', 'package.json']);
    g(lane, ['commit', '-q', '-m', 'no longer an npm project']);
    g(path.join(ws, 'web'), ['merge', '-q', '--ff-only', BRANCH]);
    assert.equal(close(ws, npm).green, 'n/a');
  });
});

T('RED-PROOF a package.json saved with a byte-order mark is read the way npm reads it, and is built', async () => {
  await withTemp((ws) => {
    const { npm } = laneWorkspace(ws, `\ufeff${BUILDS}`);
    const r = close(ws, npm);
    assert.equal(r.green, 'yes', `green graded ${r.green}: ${r.note}`);
  });
});

T('a checkout that is there and simply has no package.json is still n/a, and so is one with no build script', async () => {
  await withTemp((dir) => {
    assert.equal(buildPlan({ checkout: dir, pkg: null, nodeModules: false }).verdict, 'n/a');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"web"}');
    assert.equal(buildPlan({ checkout: dir, pkg: { name: 'web' }, nodeModules: false }).verdict, 'n/a');
  });
});

// ---------------------------------------------------------------- the time limit

const nodeBuild = (script) => ({ command: 'node', args: ['-e', script], label: 'node build' });
const nodeOnPath = () => ({ command: process.execPath, tried: [], shellOnly: null, searched: 1 });

T('RED-PROOF a time limit longer than a Node timer can hold does not kill the build after 1 ms', async () => {
  const t = buildTimeoutFrom({ PANDORAS_BUILD_TIMEOUT_MS: '3000000000' });
  assert.equal(t.timeoutMs, BUILD_TIMEOUT_MS, 'a limit Node cannot time was accepted');
  assert.match(t.note ?? '', /3000000000/);
  const env = { ...process.env, PANDORAS_BUILD_TIMEOUT_MS: '3000000000' };
  const r = await runBuild(buildPlan({ checkout: os.tmpdir(), pkg: null, build: nodeBuild('setTimeout(() => {}, 300)'), env, lookup: nodeOnPath }), { env });
  assert.equal(r.verdict, 'yes', r.why);
});

T('RED-PROOF a time limit that was not used is said on the gate\'s own line, not dropped', async () => {
  const env = { ...process.env, PANDORAS_BUILD_TIMEOUT_MS: '20m' };
  for (const [script, verdict] of [['', 'yes'], ['process.exit(3)', 'no']]) {
    const r = await runBuild(buildPlan({ checkout: os.tmpdir(), pkg: null, build: nodeBuild(script), env, lookup: nodeOnPath }), { env });
    assert.equal(r.verdict, verdict, r.why);
    assert.match(r.why, /PANDORAS_BUILD_TIMEOUT_MS="20m"/, `the operator's limit was ignored and the line does not say so: ${r.why}`);
  }
});

// ---------------------------------------------------------------- a declared command comes from outside the checkout

T('RED-PROOF a declared command is never taken from inside the checkout, even when an absolute PATH entry points into it', async () => {
  await withTemp((ws) => {
    const checkout = path.join(ws, 'web-lane');
    const inside = path.join(checkout, 'node_modules', '.bin');
    const outside = path.join(ws, 'tools');
    const exe = process.platform === 'win32' ? 'demo-tool.exe' : 'demo-tool';
    for (const d of [inside, outside]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, exe), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const plan = (...dirs) => buildPlan({ checkout, pkg: null, build: { command: 'demo-tool', args: [], label: 'demo-tool' }, env: { PATH: dirs.join(path.delimiter) } });
    const only = plan(inside);
    assert.equal(only.verdict, 'skip', `the repository's own ${only.command} would run as its gate`);
    assert.match(only.why, /inside/);
    assert.equal(plan(inside, outside).command, path.join(outside, exe), 'the lookup did not go on to the next PATH entry');
  });
});

T('RED-PROOF a link inside the checkout that leads out of it is still the repository choosing what runs', async () => {
  await withTemp((ws) => {
    const checkout = path.join(ws, 'web-lane');
    const outside = path.join(ws, 'tools');
    const exe = process.platform === 'win32' ? 'demo-tool.exe' : 'demo-tool';
    for (const d of [checkout, outside]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(outside, exe), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // Directory junctions, which need no privilege on Windows; elsewhere the type is ignored.
    fs.symlinkSync(outside, path.join(checkout, 'bin'), 'junction');
    fs.symlinkSync(checkout, path.join(ws, 'alias'), 'junction');
    const plan = (dir) => buildPlan({ checkout, pkg: null, build: { command: 'demo-tool', args: [], label: 'demo-tool' }, env: { PATH: dir } });
    for (const dir of [path.join(checkout, 'bin'), path.join(ws, 'alias', 'bin')]) {
      const p = plan(dir);
      assert.equal(p.verdict, 'skip', `${path.relative(ws, dir)} is in the repository, and its ${exe} would run as the repository's own gate`);
      assert.match(p.why, /inside/);
    }
    assert.equal(plan(outside).command, path.join(outside, exe), 'the same file reached from outside the checkout is still used');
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
console.log(`BUILD INPUTS ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${tests.filter((t) => t.name.startsWith('RED-PROOF')).length} of them are RED-PROOF: each asserts that a build nobody ran, or ran under the wrong limit, is not graded as though it had been.`);
if (fails.length) {
  throw new Error(`build-inputs-test.mjs: ${fails.length}/${tests.length} assertion(s) failed — see FAIL lines above.`);
}
