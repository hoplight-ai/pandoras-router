// land-revert-cli-test.mjs — `land` and `revert` driven through the front door against real
// throwaway repositories.
//
// The ledger's LAND row is what makes undoing a lane one lookup, so the cases here are the ways that
// row, or main itself, came out wrong while the command said it had worked: a row pointing at another
// lane's merge, two rows for one merge, a flag that was misread and merged anyway, a "main is back
// where it was" that was not, and a next step that did not carry the work it was printed for.
//
// Every fixture is a fresh directory under os.tmpdir(), and every git call in it reads its identity
// from the fixture's own repository. No network: the only remote is a bare repository beside it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withLock } from '../src/lib/lock.mjs';
import { commandPath } from '../src/lib/land.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, '..', 'src', 'bin', 'router.mjs');
const LANES_HEADER = '# LANES fixture for land-revert-cli-test.mjs\n';

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A workspace with one repository, `web`, on main with one commit. `name` lets a path hold a space. */
async function workspace(fn, { name = 'ws', remote = false } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-land-'));
  const root = path.join(top, name);
  const web = path.join(root, 'web');
  const state = path.join(root, '_handoffs', '_lanes');
  fs.mkdirSync(web, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  for (const f of ['POLICY.md', 'PREFIXES.md', 'CLAIMS.md']) fs.copyFileSync(path.join(HERE, '..', 'examples', f), path.join(state, f));
  fs.writeFileSync(path.join(state, 'LANES.md'), LANES_HEADER);
  git(web, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'Land Test'], ['user.email', 'land-test@example.com'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']]) git(web, 'config', k, v);
  fs.writeFileSync(path.join(web, 'base.txt'), 'base\n');
  git(web, 'add', '.');
  git(web, 'commit', '-q', '-m', 'base');
  const w = {
    top, root, web,
    ledger: () => fs.readFileSync(path.join(state, 'LANES.md'), 'utf8'),
    rows: (kind) => w.ledger().split('\n').filter((l) => l.startsWith(`${kind} |`)),
    /** An open lane whose branch adds one file of its own. */
    lane(id) {
      git(web, 'checkout', '-q', '-b', `${id}-work`);
      fs.writeFileSync(path.join(web, `${id}.txt`), `${id}\n`);
      git(web, 'add', '.');
      git(web, 'commit', '-q', '-m', id);
      git(web, 'checkout', '-q', 'main');
      fs.appendFileSync(path.join(state, 'LANES.md'), `OPEN | ${id} | web | ${id}-work | web-${id} | - | done-${id}.md | ${id}.txt | s-${id} | 2026-01-01T00:00:00Z | -\n`);
    },
    head: () => git(web, 'rev-parse', 'HEAD'),
    run(args, { cwd = root, env = {} } = {}) {
      const r = spawnSync(process.execPath, [ROUTER, ...args], { cwd, encoding: 'utf8', env: { ...process.env, PANDORAS_ROOT: root, ...env } });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    },
    start(args) {
      const child = spawn(process.execPath, [ROUTER, ...args], { cwd: root, env: { ...process.env, PANDORAS_ROOT: root }, stdio: 'ignore' });
      return { child, done: new Promise((resolve) => child.on('close', resolve)) };
    },
  };
  if (remote) {
    git(top, 'init', '-q', '--bare', '-b', 'main', 'web.git');
    git(web, 'remote', 'add', 'origin', path.join(top, 'web.git'));
    git(web, 'push', '-q', 'origin', 'main');
    git(web, 'fetch', '-q', 'origin');
  }
  try { return await fn(w); } finally { fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }); }
}

/** The first `git ...` command a line of output offers after this label, split the way a shell splits it. */
function printedGit(out, label) {
  const line = out.split('\n').find((l) => l.includes(label) && l.includes('git '));
  assert.ok(line, `no "${label}" line carrying a git command in:\n${out}`);
  const words = [...line.slice(line.indexOf('git ')).split(/ {2,}/)[0].matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
  return words.slice(1);
}

// ---------------------------------------------------------------- a tag called main
T('RED-PROOF a tag named main does not take a checkout off main, and a detached one is still refused', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'tag', 'main');
  const landed = w.run(['land', 'ceiling1']);
  assert.equal(landed.status, 0, landed.out);
  const undone = w.run(['revert', 'ceiling1']);
  assert.equal(undone.status, 0, undone.out);
  w.lane('pool2');
  git(w.web, 'checkout', '-q', '--detach');
  const r = w.run(['land', 'pool2']);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /not on main/);
}));

// ---------------------------------------------------------------- L1: --record
T('RED-PROOF L1: --record refuses a merge that landed another lane, so revert cannot undo the wrong one', () => workspace((w) => {
  w.lane('ceiling1');
  w.lane('pool2');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  const r = w.run(['land', 'pool2', '--record', w.head()]);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /REFUSED: .*pool2-work/);
  assert.equal(w.rows('LAND').length, 1, 'no LAND row may link pool2 to the merge that landed ceiling1');
  w.run(['revert', 'pool2']);
  assert.ok(fs.existsSync(path.join(w.web, 'ceiling1.txt')), 'reverting pool2 took ceiling1 off main');
}));
T('RED-PROOF L1: --record refuses a merge that is not on main', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'checkout', '-q', '-b', 'side');
  git(w.web, 'merge', '-q', '--no-ff', '-m', 'by hand, on the wrong branch', 'ceiling1-work');
  const side = w.head();
  git(w.web, 'checkout', '-q', 'main');
  const r = w.run(['land', 'ceiling1', '--record', side]);
  assert.equal(r.status, 2, r.out);
  assert.equal(w.rows('LAND').length, 0);
}));
T('RED-PROOF L1: recording one merge twice is refused, because two LAND rows make revert refuse for good', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'merge', '-q', '--no-ff', '-m', 'by hand', 'ceiling1-work');
  assert.equal(w.run(['land', 'ceiling1', '--record', w.head()]).status, 0);
  assert.equal(w.run(['land', 'ceiling1', '--record', w.head()]).status, 2);
  assert.equal(w.rows('LAND').length, 1);
  const r = w.run(['revert', 'ceiling1']);
  assert.equal(r.status, 0, r.out);
}));
T('L1: --record still records a hand merge, including one whose branch was deleted afterwards', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'merge', '-q', '--no-ff', '-m', 'by hand', 'ceiling1-work');
  git(w.web, 'branch', '-q', '-D', 'ceiling1-work');
  const r = w.run(['land', 'ceiling1', '--record', w.head().slice(0, 10)]);
  assert.equal(r.status, 0, r.out);
  assert.ok(w.rows('LAND')[0].includes(` | ${w.head()} | `), 'the row must carry the full merge sha');
}));

// ---------------------------------------------------------------- L2: bad arguments
T('RED-PROOF L2: `--record` with no sha asks for one, it does not land the lane', () => workspace((w) => {
  w.lane('ceiling1');
  const before = w.head();
  const r = w.run(['land', 'ceiling1', '--record']);
  assert.equal(r.status, 2, r.out);
  assert.equal(w.head(), before, 'main moved');
}));
T('RED-PROOF L2: --dry-run writes nothing with --record either', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'merge', '-q', '--no-ff', '-m', 'by hand', 'ceiling1-work');
  const before = w.ledger();
  const r = w.run(['land', 'ceiling1', '--record', w.head(), '--dry-run']);
  assert.equal(r.status, 0, r.out);
  assert.equal(w.ledger(), before);
}));
T('RED-PROOF L2: a misspelled --dry-run is refused by name, never read as "go ahead"', () => workspace((w) => {
  w.lane('ceiling1');
  const before = w.head();
  const land = w.run(['land', 'ceiling1', '--dryrun']);
  assert.equal(land.status, 2, land.out);
  assert.match(land.out, /--dryrun/);
  assert.equal(w.head(), before, 'land merged');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  const landed = w.head();
  const revert = w.run(['revert', 'ceiling1', '--dryrun']);
  assert.equal(revert.status, 2, revert.out);
  assert.match(revert.out, /--dryrun/);
  assert.equal(w.head(), landed, 'revert committed');
}));
T('RED-PROOF L2: a second lane id is refused, not dropped in silence', () => workspace((w) => {
  w.lane('ceiling1');
  w.lane('pool2');
  const before = w.head();
  assert.equal(w.run(['land', 'ceiling1', 'pool2']).status, 2);
  assert.equal(w.run(['revert', 'ceiling1', 'pool2']).status, 2);
  assert.equal(w.head(), before);
}));

// ---------------------------------------------------------------- L3: the merge and its record are one step
T('RED-PROOF L3: while another process holds the ledger, land waits before it merges, not after', () => workspace(async (w) => {
  w.lane('ceiling1');
  const before = w.head();
  const run = withLock(w.root, () => {
    const started = w.start(['land', 'ceiling1']);
    const until = Date.now() + 2000;
    while (Date.now() < until && w.head() === before) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    assert.equal(w.head(), before, 'main carries a merge that no LAND row could be written for');
    return started;
  });
  assert.equal(await run.done, 0);
  assert.equal(w.rows('LAND').length, 1);
}));
T('RED-PROOF L3: one lane landed by several dispatchers at once gets one merge, one LAND row, and can be reverted', () => workspace(async (w) => {
  w.lane('ceiling1');
  const codes = await Promise.all([1, 2, 3, 4].map(() => w.start(['land', 'ceiling1']).done));
  assert.equal(w.rows('LAND').length, 1, `exit codes ${codes.join(' ')}`);
  assert.equal(codes.filter((c) => c === 0).length, 1, `exactly one may report a landing, got exit codes ${codes.join(' ')}`);
  const r = w.run(['revert', 'ceiling1']);
  assert.equal(r.status, 0, r.out);
}));

// ---------------------------------------------------------------- L4: a tag that shares the branch's name
T('RED-PROOF L4: a tag with the lane branch\'s name does not stand in for the branch', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'tag', 'ceiling1-work', 'main');
  const r = w.run(['land', 'ceiling1']);
  assert.equal(r.status, 0, r.out);
  assert.ok(fs.existsSync(path.join(w.web, 'ceiling1.txt')));
}));

// ---------------------------------------------------------------- L5: a failure says what failed, and leaves main as it says
T('RED-PROOF L5: a merge git would not commit is reported in git\'s own words, not as a conflict', () => workspace((w) => {
  w.lane('ceiling1');
  const before = w.head();
  git(w.web, 'config', '--unset', 'user.name');
  git(w.web, 'config', '--unset', 'user.email');
  const cfg = path.join(w.top, 'gitconfig');
  fs.writeFileSync(cfg, '[user]\n\tuseConfigOnly = true\n');
  const env = { GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', EMAIL: '' };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) env[k] = undefined;
  const r = w.run(['land', 'ceiling1'], { env });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /user\.email|email was given/i, 'the output must carry the reason git gave');
  assert.equal(w.head(), before);
  assert.equal(git(w.web, 'status', '--porcelain'), '');
  assert.equal(w.rows('LAND').length, 0);
}));
T('RED-PROOF L5: when git will not commit a revert, main really is back where it was', () => workspace((w) => {
  w.lane('ceiling1');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  const landed = w.head();
  // Git for Windows ships the sh its own hooks run under, so this needs no shell on PATH.
  const hook = path.join(w.web, '.git', 'hooks', 'prepare-commit-msg');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const r = w.run(['revert', 'ceiling1']);
  assert.equal(r.status, 2, r.out);
  assert.equal(w.head(), landed);
  assert.equal(git(w.web, 'status', '--porcelain'), '', 'the reversal is still staged on main');
  assert.equal(w.rows('REVERT').length, 0);
}));

// ---------------------------------------------------------------- L6: the next step works when pasted
T('RED-PROOF L6: the command revert prints next puts the revert commit on the remote', () => workspace((w) => {
  w.lane('ceiling1');
  assert.equal(w.run(['land', 'ceiling1', '--push']).status, 0);
  const r = w.run(['revert', 'ceiling1']);
  assert.equal(r.status, 0, r.out);
  const reverted = w.head();
  const next = spawnSync('git', printedGit(r.out, 'next:'), { cwd: w.root, encoding: 'utf8' });
  assert.equal(next.status, 0, next.stderr);
  const bare = path.join(w.top, 'web.git');
  assert.notEqual(git(bare, 'for-each-ref', '--contains', reverted, 'refs/heads'), '', 'no branch on the remote carries the revert, so a pull request would be empty');
  assert.notEqual(git(bare, 'rev-parse', 'main'), reverted, 'it must not push main itself: main is reached by a pull request');
}, { remote: true }));
T('RED-PROOF L6: with no remote, revert says there is nothing to push', () => workspace((w) => {
  w.lane('ceiling1');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  const r = w.run(['revert', 'ceiling1']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /no remote/);
  assert.doesNotMatch(r.out, /pull request/);
}));
T('RED-PROOF L6: run from another directory with PANDORAS_ROOT, as the README does, the printed commands still find the repository', () => workspace((w) => {
  const elsewhere = path.join(w.top, 'else where');
  fs.mkdirSync(elsewhere);
  w.lane('ceiling1');
  const landed = w.run(['land', 'ceiling1'], { cwd: elsewhere });
  assert.equal(landed.status, 0, landed.out);
  assert.doesNotMatch(landed.out, /leave it out/, 'a space is quoted, so nothing was left out of the commands');
  const push = spawnSync('git', printedGit(landed.out, 'Next:'), { cwd: elsewhere, encoding: 'utf8' });
  assert.equal(push.status, 0, push.stderr);
  const undo = spawnSync('git', [...printedGit(landed.out, 'revert:'), '--no-edit'], { cwd: elsewhere, encoding: 'utf8' });
  assert.equal(undo.status, 0, undo.stderr);
}, { remote: true, name: 'my workspace' }));

// ---------------------------------------------------------------- L7: the driver run through a link
T('RED-PROOF L7: revert.mjs run through a linked directory does its work, rather than exiting 0 in silence', () => workspace((w) => {
  const link = path.join(w.top, 'linked');
  fs.symlinkSync(path.join(HERE, '..'), link, process.platform === 'win32' ? 'junction' : 'dir');
  const r = spawnSync(process.execPath, [path.join(link, 'src', 'bin', 'revert.mjs'), 'ghost1'], { cwd: w.root, encoding: 'utf8', env: { ...process.env, PANDORAS_ROOT: w.root } });
  assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /REFUSED: no lane "ghost1"/);
}));

// ---------------------------------------------------------------- L8: which main, and whose merge
T('RED-PROOF L8: --record takes a merge made on the host and fetched, before local main is pulled', () => workspace((w) => {
  w.lane('ceiling1');
  const before = w.head();
  git(w.web, 'checkout', '-q', '--detach');
  git(w.web, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #1', 'ceiling1-work');
  const merge = w.head();
  git(w.web, 'push', '-q', 'origin', 'HEAD:main');
  git(w.web, 'fetch', '-q', 'origin');
  git(w.web, 'checkout', '-q', 'main');
  assert.equal(w.head(), before, 'the fixture needs local main behind the host');
  const r = w.run(['land', 'ceiling1', '--record', merge]);
  assert.equal(r.status, 0, r.out);
  assert.equal(w.rows('LAND').length, 1);
}, { remote: true }));
T('RED-PROOF L8: a tag named main does not stand in for the branch main', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'tag', 'main');
  git(w.web, 'merge', '-q', '--no-ff', '-m', 'by hand', 'ceiling1-work');
  const r = w.run(['land', 'ceiling1', '--record', w.head()]);
  assert.equal(r.status, 0, r.out);
}));
T('RED-PROOF L8: with its own branch deleted, a lane still cannot record the merge that landed another', () => workspace((w) => {
  w.lane('ceiling1');
  w.lane('pool2');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  git(w.web, 'branch', '-q', '-D', 'pool2-work');
  const r = w.run(['land', 'pool2', '--record', w.head()]);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /REFUSED: .*ceiling1/);
  assert.equal(w.rows('LAND').length, 1);
}));
T('RED-PROOF L8: nor the earlier of two merges that landed another lane', () => workspace((w) => {
  w.lane('ceiling1');
  w.lane('pool2');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  const first = w.head();
  git(w.web, 'checkout', '-q', 'ceiling1-work');
  git(w.web, 'merge', '-q', '--ff-only', 'main');
  git(w.web, 'commit', '-q', '--allow-empty', '-m', 'one more');
  git(w.web, 'checkout', '-q', 'main');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  git(w.web, 'branch', '-q', '-D', 'pool2-work');
  const r = w.run(['land', 'pool2', '--record', first]);
  assert.equal(r.status, 2, r.out);
  assert.equal(w.rows('LAND').length, 2);
}));
T('RED-PROOF L8: a branch that gained commits after its hand merge is told so, not that the merge is somebody else\'s', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'merge', '-q', '--no-ff', '-m', 'by hand', 'ceiling1-work');
  const merge = w.head();
  git(w.web, 'checkout', '-q', 'ceiling1-work');
  git(w.web, 'commit', '-q', '--allow-empty', '-m', 'one more');
  git(w.web, 'checkout', '-q', 'main');
  const r = w.run(['land', 'ceiling1', '--record', merge]);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /commits? .*after|gained/);
  assert.doesNotMatch(r.out, /somebody else/);
  assert.equal(w.rows('LAND').length, 0);
}));

// ---------------------------------------------------------------- L9: what else the printed push would publish
T('RED-PROOF L9: revert says how many other unpushed commits its next step would send, and when the landing is one of them', () => workspace((w) => {
  w.lane('ceiling1');
  assert.equal(w.run(['land', 'ceiling1', '--push']).status, 0);
  git(w.web, 'commit', '-q', '--allow-empty', '-m', 'unrelated one');
  git(w.web, 'commit', '-q', '--allow-empty', '-m', 'unrelated two');
  const pushed = w.run(['revert', 'ceiling1']);
  assert.equal(pushed.status, 0, pushed.out);
  assert.match(pushed.out, /\b2 other commits\b/);
  assert.doesNotMatch(pushed.out, /never pushed/);
  w.lane('pool2');
  git(w.web, 'push', '-q', 'origin', 'main');
  assert.equal(w.run(['land', 'pool2']).status, 0);
  const local = w.run(['revert', 'pool2']);
  assert.equal(local.status, 0, local.out);
  assert.match(local.out, /never pushed/);
}, { remote: true }));
T('L9: with nothing else waiting on main, revert mentions no other commits', () => workspace((w) => {
  w.lane('ceiling1');
  assert.equal(w.run(['land', 'ceiling1', '--push']).status, 0);
  const r = w.run(['revert', 'ceiling1']);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /other commit|never pushed/);
}, { remote: true }));

// ---------------------------------------------------------------- L10: a printed command never runs part of a path
T('RED-PROOF L10: a path holding `$(...)`, a backtick or a quote is never put inside a command to paste', () => workspace((w) => {
  for (const name of ['a $(id) b', 'a`id`b', 'a "b', 'a$HOME']) {
    const printed = commandPath(path.join(w.top, name), w.top);
    assert.doesNotMatch(printed, /[$`]|."./, `printed as ${printed}`);
  }
  assert.equal(commandPath(path.join(w.top, 'my workspace', 'web'), w.top), '"my workspace/web"');
  const elsewhere = path.join(w.top, 'elsewhere');
  fs.mkdirSync(elsewhere);
  w.lane('ceiling1');
  for (const verb of ['land', 'revert']) {
    const r = w.run([verb, 'ceiling1'], { cwd: elsewhere });
    assert.equal(r.status, 0, r.out);
    const commands = r.out.split('\n').filter((l) => l.includes('git -C '));
    assert.ok(commands.length > 0, r.out);
    for (const l of commands) assert.doesNotMatch(l, /\$\(/, `pasting this runs part of the path: ${l}`);
    assert.ok(r.out.includes(w.web), `the directory a command could not carry has to be named beside it:\n${r.out}`);
  }
}, { name: 'ws $(id)' }));

T('RED-PROOF L10: a path separated by backslashes, as on Windows, is not taken for one that quotes cannot carry', () => workspace((w) => {
  const elsewhere = path.join(w.top, 'elsewhere');
  fs.mkdirSync(elsewhere);
  w.lane('ceiling1');
  // What `path` answers on Windows, for the relative paths these commands print. Loaded before the driver.
  const asWindows = "import path from 'node:path'; const r = path.relative; path.relative = (a, b) => r(a, b).split('/').join('\\\\'); path.sep = '\\\\';";
  const env = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(asWindows)}` };
  for (const verb of ['land', 'revert']) {
    const out = w.run([verb, 'ceiling1'], { cwd: elsewhere, env });
    assert.equal(out.status, 0, out.out);
    assert.doesNotMatch(out.out, /leave it out/, `${verb} says the path was left out`);
    assert.match(out.out, /git -C "?\.\.\/\S*ws\/web"? /, `${verb} did not print the path`);
  }
}));
T('RED-PROOF L10: a refusal whose command leaves out the lane worktree names the worktree, not only the main checkout', () => workspace((w) => {
  w.lane('ceiling1');
  git(w.web, 'commit', '-q', '--allow-empty', '-m', 'main moved');
  const elsewhere = path.join(w.top, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const r = w.run(['land', 'ceiling1'], { cwd: elsewhere });
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /from the lane worktree: git -C QUOTE/);
  const named = r.out.split('from the lane worktree')[0].split('\n').filter((l) => l.includes(w.root));
  assert.ok(named.at(-1)?.includes(path.join(w.root, 'web-ceiling1')), `the last path named above the command is not the worktree:\n${r.out}`);
}, { name: 'ws $(id)' }));

// ---------------------------------------------------------------- L11: the lock lost while git was working
/** A hook of the repository's own that takes as long as five minutes would: another process has broken the lock and holds it. */
function loseLockIn(w, hook) {
  const lock = path.join(w.root, '_handoffs', '_lanes', '.lock');
  const file = path.join(w.web, '.git', 'hooks', hook);
  const other = JSON.stringify({ pid: 1, host: 'another-host', at: new Date().toISOString(), by: 'router.mjs', nonce: 'other' });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s' '${other}' > '${lock.split(path.sep).join('/')}'\n`, { mode: 0o755 });
  return () => { fs.rmSync(file); fs.rmSync(lock); };
}
T('RED-PROOF L11: a landing that loses the lock during the merge says the merge stands and prints the command that records it', () => workspace((w) => {
  w.lane('ceiling1');
  const over = loseLockIn(w, 'post-merge');
  const r = w.run(['land', 'ceiling1']);
  over();
  assert.equal(r.status, 1, r.out);
  assert.equal(w.rows('LAND').length, 0, 'the fixture must have cost the landing its row');
  assert.doesNotMatch(r.out, /^\s+at .*:\d+:\d+/m, 'a stack trace is not an answer');
  assert.doesNotMatch(r.out, /Run the command again/i, 'running land again is refused: the lane is on main already');
  const line = r.out.split('\n').find((l) => l.includes('pandoras-router land ceiling1 --record '));
  assert.ok(line, r.out);
  const sha = line.split('--record ')[1].trim();
  assert.equal(sha, w.head());
  const fixed = w.run(['land', 'ceiling1', '--record', sha]);
  assert.equal(fixed.status, 0, fixed.out);
  assert.equal(w.run(['revert', 'ceiling1']).status, 0);
}));
T('RED-PROOF L11: a revert that loses the lock during the commit says main already carries it and prints the row the ledger is missing', () => workspace((w) => {
  w.lane('ceiling1');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  const over = loseLockIn(w, 'post-commit');
  const r = w.run(['revert', 'ceiling1']);
  over();
  assert.equal(r.status, 1, r.out);
  assert.ok(!fs.existsSync(path.join(w.web, 'ceiling1.txt')), 'the fixture must have reverted the lane');
  assert.equal(w.rows('REVERT').length, 0, 'the fixture must have cost the revert its row');
  assert.doesNotMatch(r.out, /^\s+at .*:\d+:\d+/m, 'a stack trace is not an answer');
  assert.doesNotMatch(r.out, /Run the command again/i);
  const row = r.out.split('\n').map((l) => l.trim()).find((l) => l.startsWith('REVERT | ceiling1 | '));
  assert.ok(row?.includes(` | ${w.head()} | `), r.out);
  fs.appendFileSync(path.join(w.root, '_handoffs', '_lanes', 'LANES.md'), `${row}\n`);
  const again = w.run(['revert', 'ceiling1']);
  assert.equal(again.status, 2, again.out);
  assert.match(again.out, /already has a REVERT record/);
}));

// ---------------------------------------------------------------- what already held
T('land refuses a dirty main, a checkout off main, an empty lane, a missing branch and a second landing, moving nothing', () => workspace((w) => {
  w.lane('ceiling1');
  const before = w.head();
  const refused = () => { const r = w.run(['land', 'ceiling1']); assert.equal(r.status, 2, r.out); assert.match(r.out, /REFUSED/); };
  fs.writeFileSync(path.join(w.web, 'loose.txt'), 'loose\n');
  refused();
  fs.rmSync(path.join(w.web, 'loose.txt'));
  git(w.web, 'checkout', '-q', 'ceiling1-work');
  refused();
  git(w.web, 'checkout', '-q', 'main');
  assert.equal(w.head(), before);
  assert.equal(w.run(['land', 'ceiling']).status, 2, 'a lane id is matched whole, never by prefix');
  assert.equal(w.run(['land', 'ceiling1']).status, 0);
  refused();
  assert.equal(w.rows('LAND').length, 1);
  git(w.web, 'branch', '-q', '-D', 'ceiling1-work');
  refused();
}));

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { await t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n').filter(Boolean).slice(0, 3).join(' ')}`);
const red = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`LAND AND REVERT ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${red} of them are RED-PROOF: each is a landing or a revert that once said it had worked and had not.`);
if (fails.length) throw new Error(`land-revert-cli-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
