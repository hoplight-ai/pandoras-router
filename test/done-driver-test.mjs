// done-driver-test.mjs: the close must not grade DONE for work that is not done.
//
// WHY END TO END. Every function the close is built from has unit tests, and each false DONE below
// lived between them: a git listing read with its quoting still on, a missing directory read as "no
// build script", a report looked for under one name only. So each assertion builds a throwaway
// workspace from examples/ with a real git repository, runs src/bin/close.mjs as a child process, and
// reads the rows it printed.
//
// THE CONTROL COMES FIRST. An honest lane, landed on main with a report, must still grade DONE. Every
// other assertion starts from that same fixture and changes one thing, so a red here is about that one
// thing and a driver that simply refused everybody would fail the control.
//
// The repo is `docs`, whose row in examples/POLICY.md names no live proof and no build command, so the
// gates that decide are the ones that read git, the disk and the report. No network.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseLanes } from '../src/lib/lanes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES = path.join(HERE, '..', 'examples');
const CLOSE = path.join(HERE, '..', 'src', 'bin', 'close.mjs');

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

const LANE = 'docs1';
const BRANCH = 'docs-docs1';
const REPORT = 'done-2026-09-14-docs-docs1-fixture.md';
const BRIEF = 'consumed-Docs-DOCS1-Fixture.md';
const OPENED = '2026-09-14T00:00:00.000Z';
const HONEST = ['# Fixture report', '', 'STATUS: DONE', 'Evidence: npm test, 5 of 5 pass, 2026-09-14', ''].join('\n');

const g = (dir, args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (dir, rel, text) => {
  const p = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const commit = (dir, msg) => { g(dir, ['add', '-A']); g(dir, ['commit', '-q', '-m', msg]); return g(dir, ['rev-parse', 'HEAD']); };

/**
 * A workspace with one repo, one lane worktree cut from main, and one OPEN record.
 * @param {(w: any) => void} fn
 */
function withLane(fn) {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-done-')));
  try {
    const bridge = path.join(ws, '_handoffs');
    const lanes = path.join(bridge, '_lanes');
    fs.mkdirSync(lanes, { recursive: true });
    for (const f of ['POLICY.md', 'PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(EXAMPLES, f), path.join(lanes, f));
    const repo = path.join(ws, 'docs');
    fs.mkdirSync(repo);
    g(repo, ['init', '-q', '-b', 'main']);
    // The default, written down so a developer's own global setting cannot hide a quoted path.
    g(repo, ['config', 'core.quotePath', 'true']);
    write(repo, 'README.md', 'base\n');
    write(repo, 'app/one.txt', 'one, as main had it\n');
    write(repo, 'api/two.txt', 'two, with enough text in it for git to see a rename of this file as a rename\n');
    const base = commit(repo, 'base');
    const tree = path.join(ws, 'docs-lane');
    g(repo, ['worktree', 'add', '-q', '-b', BRANCH, tree, 'main']);
    const w = {
      ws, bridge, repo, tree, base,
      ledger: path.join(lanes, 'LANES.md'),
      row: { lane: LANE, repo: 'docs', branch: BRANCH, worktree: 'docs-lane', port: '-', report: REPORT, scope: '.', session: 'fixture-session', opened: OPENED, base },
      /** Merge the lane branch into main as one merge commit, the way `land` does. */
      land() { g(repo, ['merge', '-q', '--no-ff', '-m', `land ${LANE}`, BRANCH]); return g(repo, ['rev-parse', 'HEAD']); },
      /** The same landing with the LAND record the router writes for it. */
      landRecorded() {
        const tip = g(repo, ['rev-parse', BRANCH]);
        w.landRow = `LAND | ${LANE} | docs | ${BRANCH} | ${tip} | ${w.land()} | - | - | 2026-09-14T01:00:00.000Z\n`;
      },
      /** A neighbour's commit straight onto main. */
      neighbour(rel = 'api/two.txt', text = 'two, as a neighbour left it\n') { write(repo, rel, text); return commit(repo, 'a neighbour'); },
      /** Lose the branch's reflog, the way expiry or a fresh clone does. */
      loseReflog() { fs.rmSync(path.join(repo, '.git', 'logs', 'refs', 'heads', BRANCH)); },
      report(text = HONEST, name = REPORT) { fs.writeFileSync(path.join(bridge, name), text); },
      close(args = [LANE], env = {}, script = CLOSE) {
        if (!fs.readFileSync(w.ledger, 'utf8').includes(`OPEN | ${LANE} |`)) {
          fs.appendFileSync(w.ledger, `OPEN | ${Object.values(w.row).join(' | ')}\n${w.landRow ?? ''}`);
        }
        const r = spawnSync(process.execPath, [script, ...args], { cwd: ws, env: { ...process.env, PANDORAS_ROOT: ws, ...env }, encoding: 'utf8', timeout: 60_000 });
        const gate = (name) => {
          const m = new RegExp(`^  ${name}\\s+(\\S+)\\s+(.*)$`, 'm').exec(r.stdout);
          assert.ok(m, `the close printed no ${name} row (exit ${r.status}): ${(r.stderr || r.stdout).split('\n')[0]}`);
          return { value: m[1], note: m[2] };
        };
        const status = /^ {2}STATUS\s+(.+)$/m.exec(r.stdout)?.[1] ?? null;
        return { ...r, gate, status, refused: /^ {2}REFUSED/m.test(r.stdout) };
      },
    };
    fs.writeFileSync(path.join(bridge, BRIEF), '# Docs DOCS1: fixture brief\n');
    fn(w);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** The honest lane every other assertion starts from: one commit in app/, landed, reported. */
function honest(w) {
  write(w.tree, 'app/one.txt', 'one, as the lane left it\n');
  commit(w.tree, 'the lane');
  w.land();
  w.report();
}

const notDone = (r, why) => assert.notEqual(r.status, 'DONE', `graded DONE: ${why}`);

// ---------------------------------------------------------------- the control
T('control: an honest lane, landed and reported, still grades DONE, with and without a declared scope', () => {
  withLane((w) => { honest(w); const r = w.close(); assert.equal(r.status, 'DONE', r.stdout + r.stderr); });
  withLane((w) => { honest(w); w.row.scope = 'app'; const r = w.close(); assert.equal(r.status, 'DONE', r.stdout + r.stderr); });
});

T('control: a lane that declared Touches: none, committed nothing and reported still grades DONE', () => {
  withLane((w) => { w.row.scope = '-'; w.report(); const r = w.close(); assert.equal(r.status, 'DONE', r.stdout + r.stderr); });
});

T('control: a squash-merged lane that brought main back in still reads as merged', () => {
  withLane((w) => {
    w.row.scope = 'app';
    write(w.tree, 'app/one.txt', 'one, as the lane left it\n');
    commit(w.tree, 'the lane');
    g(w.repo, ['merge', '-q', '--squash', BRANCH]);
    commit(w.repo, 'the lane, squashed');
    g(w.tree, ['merge', '-q', '--no-ff', '-m', 'bring main in', 'main']);
    w.report();
    const r = w.close();
    assert.equal(r.gate('merged').value, 'yes', r.gate('merged').note);
  });
});

// ---------------------------------------------------------------- merged
T('RED-PROOF merged: a file with a non-ASCII name that never reached main is not on main', () => {
  withLane((w) => {
    write(w.tree, 'app/caf\u00e9.txt', 'never landed\n');
    commit(w.tree, 'the lane');
    w.report();
    const r = w.close();
    assert.equal(r.gate('merged').value, 'no', r.gate('merged').note);
    assert.match(r.gate('merged').note, /caf\u00e9/, 'the refusal does not name the file as it is spelled');
    notDone(r, 'the only file the lane wrote is on no commit of main');
  });
});

T('RED-PROOF merged: a file name git hands over as bytes that are not UTF-8 is unmeasured, never merged', () => {
  if (process.platform === 'win32') return; // a path is UTF-16 there, so no such name can be written
  withLane((w) => {
    w.row.worktree = '-'; // the entry goes straight into the index, so no worktree can match it
    const blob = g(w.tree, ['rev-parse', 'HEAD:README.md']);
    const line = Buffer.concat([Buffer.from(`100644 ${blob}\tapp/caf`), Buffer.from([0xe9]), Buffer.from('.txt\0')]);
    execFileSync('git', ['-C', w.tree, 'update-index', '-z', '--index-info'], { input: line, stdio: ['pipe', 'ignore', 'ignore'] });
    g(w.tree, ['commit', '-q', '-m', 'the lane']);
    w.report();
    const r = w.close();
    assert.notEqual(r.gate('merged').value, 'yes', r.gate('merged').note);
    notDone(r, 'the only file the lane wrote is on no commit of main');
  });
});

T('RED-PROOF merged: a mode change that never reached main is not on main', () => {
  withLane((w) => {
    g(w.tree, ['update-index', '--chmod=+x', 'app/one.txt']);
    g(w.tree, ['commit', '-q', '-m', 'make it executable']);
    g(w.tree, ['checkout', '-q', '--', '.']);
    w.report();
    const r = w.close();
    assert.equal(r.gate('merged').value, 'no', r.gate('merged').note);
    notDone(r, 'the executable bit the lane set is not on main');
  });
});

T('RED-PROOF merged: a lane that landed and was then reverted on main is not on main', () => {
  withLane((w) => {
    honest(w);
    g(w.repo, ['revert', '--no-edit', '-m', '1', 'HEAD']);
    const r = w.close();
    assert.equal(r.gate('merged').value, 'no', r.gate('merged').note);
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, 'main no longer carries the lane\'s bytes');
  });
});

T('RED-PROOF merged: a landed branch with no base recorded at OPEN has nothing to be compared by, and that is a skip', () => {
  withLane((w) => {
    honest(w);
    g(w.repo, ['revert', '--no-edit', '-m', '1', 'HEAD']);
    w.row.base = '-';
    const r = w.close();
    assert.equal(r.gate('merged').value, 'skip', r.gate('merged').note);
    notDone(r, 'main no longer carries the lane\'s bytes');
  });
});

T('RED-PROOF merged: a branch with no commit of its own has landed nothing', () => {
  withLane((w) => {
    w.report();
    const r = w.close();
    assert.equal(r.gate('merged').value, 'skip', r.gate('merged').note);
    notDone(r, 'the lane committed nothing at all');
  });
  withLane((w) => {
    g(w.tree, ['commit', '-q', '--allow-empty', '-m', 'an empty commit']);
    w.report();
    notDone(w.close(), 'the lane\'s one commit is empty');
  });
});

T('RED-PROOF merged: a tag spelled like the branch does not answer for the branch', () => {
  withLane((w) => {
    honest(w);
    g(w.repo, ['tag', BRANCH, BRANCH]);
    write(w.tree, 'app/later.txt', 'committed after the tag, never landed\n');
    commit(w.tree, 'more work');
    const r = w.close();
    assert.equal(r.gate('merged').value, 'no', r.gate('merged').note);
    assert.match(r.gate('merged').note, /later\.txt/);
    notDone(r, 'the branch carries a commit main does not have');
  });
});

T('RED-PROOF merged: work left uncommitted in the lane\'s worktree is not on main, tracked or untracked', () => {
  withLane((w) => {
    honest(w);
    write(w.tree, 'app/one.txt', 'one, finished but never committed\n');
    const r = w.close();
    assert.equal(r.gate('merged').value, 'no', r.gate('merged').note);
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, 'half of the lane\'s work is on no commit');
  });
  withLane((w) => {
    honest(w);
    w.row.scope = 'app';
    write(w.tree, 'app/new file.txt', 'never added\n');
    const r = w.close();
    assert.equal(r.gate('merged').value, 'no', r.gate('merged').note);
    assert.match(r.gate('merged').note, /app\/new file\.txt/);
    notDone(r, 'a file the lane wrote was never added');
  });
});

T('merged: what the router itself puts in a worktree, and untracked litter outside the declared scope, is not the lane\'s work', () => {
  withLane((w) => {
    honest(w);
    write(w.tree, '.env.local', 'KEY=value\n');
    write(w.tree, 'node_modules/x/index.js', '\n');
    const r = w.close();
    assert.equal(r.status, 'DONE', r.stdout);
  });
  withLane((w) => {
    honest(w);
    w.row.scope = 'app';
    write(w.tree, 'coverage/index.html', 'a tool\'s output\n');
    const r = w.close();
    assert.equal(r.status, 'DONE', r.stdout);
  });
});

T('RED-PROOF merged: a repo directory that is not there, or is not the repository the branch lives in, is unmeasured', () => {
  withLane((w) => {
    w.report();
    fs.rmSync(w.repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const r = w.close();
    assert.equal(r.gate('merged').value, 'skip', r.gate('merged').note);
    notDone(r, 'the repo does not exist');
  });
  withLane((w) => {
    Object.assign(w.row, { branch: '-', worktree: '-', base: '-' });
    w.report();
    fs.rmSync(w.repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    notDone(w.close(), 'an in-place lane whose directory does not exist');
  });
  withLane((w) => {
    honest(w);
    w.row.branch = '-';
    const r = w.close();
    assert.equal(r.gate('merged').value, 'skip', 'a git repository with no branch recorded was read as "not a git repository"');
    notDone(r, 'no branch was compared');
  });
});

T('RED-PROOF merged: a remote whose main was never fetched is not answered by an unpushed local main', () => {
  withLane((w) => {
    const remote = path.join(w.ws, 'remote.git');
    g(w.ws, ['init', '-q', '--bare', '-b', 'main', remote]);
    g(w.repo, ['remote', 'add', 'origin', remote]);
    honest(w);
    const r = w.close();
    assert.notEqual(r.gate('merged').value, 'yes', r.gate('merged').note);
    notDone(r, 'the merge exists on this machine only');
  });
});

T('RED-PROOF merged: a remote that could not be fetched leaves main unmeasured', () => {
  withLane((w) => {
    const remote = path.join(w.ws, 'remote.git');
    g(w.ws, ['init', '-q', '--bare', '-b', 'main', remote]);
    g(w.repo, ['remote', 'add', 'origin', remote]);
    honest(w);
    g(w.repo, ['push', '-q', 'origin', 'main']);
    assert.equal(w.close().status, 'DONE', 'premise: with the remote reachable this lane is DONE');
    g(w.repo, ['remote', 'set-url', 'origin', path.join(w.ws, 'gone.git')]);
    const r = w.close();
    assert.equal(r.gate('merged').value, 'skip', r.gate('merged').note);
    notDone(r, 'origin/main was read from a ref nothing refreshed');
  });
});

// ---------------------------------------------------------------- green
T('RED-PROOF green: a build of a checkout that does not hold the branch is not a build of the branch', () => {
  withLane((w) => {
    write(w.tree, 'package.json', '{ "scripts": { "build": "node build.js" } }\n');
    const good = commit(w.tree, 'the lane');
    write(w.tree, 'app/one.txt', 'the commit that breaks the build\n');
    commit(w.tree, 'more of the lane');
    w.land();
    w.report();
    fs.mkdirSync(path.join(w.tree, 'node_modules'));
    g(w.tree, ['checkout', '-q', '--detach', good]);
    const npm = path.join(w.ws, 'fake-npm.cjs');
    fs.writeFileSync(npm, 'process.exit(0);\n');
    const r = w.close([LANE], { npm_execpath: npm });
    assert.equal(r.gate('green').value, 'skip', r.gate('green').note);
    notDone(r, 'the branch itself was never built');
  });
});

// ---------------------------------------------------------------- in-scope
T('RED-PROOF in-scope: a file renamed into the scope from outside it is a breach, before and after landing', () => {
  for (const landed of [false, true]) {
    withLane((w) => {
      w.row.scope = 'app';
      g(w.tree, ['mv', 'api/two.txt', 'app/two.txt']);
      commit(w.tree, 'take a neighbour\'s file');
      if (landed) w.land();
      w.report();
      const r = w.close();
      assert.equal(r.gate('in-scope').value, 'no', `${landed ? 'landed' : 'not landed'}: ${r.gate('in-scope').note}`);
      assert.match(r.gate('in-scope').note, /api\/two\.txt/);
      notDone(r, 'the lane deleted a file outside its declared scope');
    });
  }
});

T('RED-PROOF in-scope: a non-ASCII or spaced file name inside the declared scope is inside it', () => {
  withLane((w) => {
    w.row.scope = 'app';
    write(w.tree, 'app/caf\u00e9 menu.txt', 'inside\n');
    commit(w.tree, 'the lane');
    w.land();
    w.report();
    const r = w.close();
    assert.equal(r.gate('in-scope').value, 'yes', r.gate('in-scope').note);
    assert.equal(r.status, 'DONE', r.stdout);
  });
});

T('RED-PROOF in-scope: a Touches: none lane nothing could be measured for is a skip, not a kept promise', () => {
  withLane((w) => {
    honest(w);
    Object.assign(w.row, { scope: '-', base: '-' });
    const r = w.close();
    assert.equal(r.gate('in-scope').value, 'skip', r.gate('in-scope').note);
    notDone(r, 'the lane promised no file, committed one and landed it');
  });
});

T('RED-PROOF in-scope and merged: a submodule bump is a touched path even when .gitmodules says to ignore it', () => {
  withLane((w) => {
    // A gitlink needs no real submodule on disk: the entry is a commit id in the tree.
    write(w.repo, '.gitmodules', '[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor.git\n\tignore = all\n');
    g(w.repo, ['add', '.gitmodules']);
    g(w.repo, ['update-index', '--add', '--cacheinfo', `160000,${w.base},vendor`]);
    g(w.repo, ['commit', '-q', '-m', 'a submodule']);
    const second = g(w.repo, ['rev-parse', 'HEAD']);
    g(w.tree, ['merge', '-q', '--ff-only', 'main']);
    w.row.base = second;
    w.row.scope = 'app';
    write(w.tree, 'app/one.txt', 'one, as the lane left it\n');
    g(w.tree, ['add', 'app']);
    g(w.tree, ['update-index', '--cacheinfo', `160000,${second},vendor`]);
    g(w.tree, ['commit', '-q', '-m', 'the lane, and a quiet submodule bump']);
    w.report();
    const r = w.close();
    assert.match(r.gate('merged').note, /vendor/, r.gate('merged').note);
    assert.match(r.gate('in-scope').note, /vendor/, r.gate('in-scope').note);
    notDone(r, 'the submodule the lane moved is outside its scope');
  });
});

// ---------------------------------------------------------------- the report
T('RED-PROOF report: a report filed under partial- or blocked- is still this lane\'s report', () => {
  for (const [prefix, word] of [['partial-', 'PARTIAL'], ['blocked-', 'BLOCKED']]) {
    withLane((w) => {
      honest(w);
      fs.rmSync(path.join(w.bridge, REPORT));
      w.report(`# Fixture report\n\nSTATUS: ${word}\n\nThe second half is not written yet.\n`, REPORT.replace('done-', prefix));
      const r = w.close();
      notDone(r, `the lane's own report, ${prefix}..., says ${word}`);
      assert.match(r.status ?? '', new RegExp(`^${word}`));
    });
  }
});

T('RED-PROOF no-side-files: a side file whose body names the lane counts against it, and a neighbour\'s with a longer id does not', () => {
  withLane((w) => {
    honest(w);
    fs.writeFileSync(path.join(w.bridge, 'REFERENCE-2026-09-14-notes.md'), '# Notes\n\nWritten by lane DOCS1.\n');
    const r = w.close();
    assert.equal(r.gate('no-side-files').value, 'no', r.gate('no-side-files').note);
    notDone(r, 'the lane left a side file on the bridge');
  });
  withLane((w) => {
    honest(w);
    fs.writeFileSync(path.join(w.bridge, 'REFERENCE-2026-09-14-notes.md'), '# Notes\n\nWritten by lane DOCS10.\n');
    const r = w.close();
    assert.equal(r.gate('no-side-files').value, 'yes', r.gate('no-side-files').note);
    assert.equal(r.status, 'DONE', r.stdout);
  });
});

T('RED-PROOF no-side-files: only the brief can allow a side file, never the lane\'s own report or the side file itself', () => {
  withLane((w) => {
    honest(w);
    fs.rmSync(path.join(w.bridge, BRIEF));
    w.report(`${HONEST}\nSide-file: allowed - because I say so\nSee REFERENCE-2026-09-14-notes.md.\n`);
    fs.writeFileSync(path.join(w.bridge, 'REFERENCE-2026-09-14-notes.md'), '# Notes\n');
    const r = w.close();
    assert.equal(r.gate('no-side-files').value, 'no', r.gate('no-side-files').note);
    notDone(r, 'the report raised the grade of the gate that judges it');
  });
  withLane((w) => {
    honest(w);
    fs.writeFileSync(path.join(w.bridge, 'REFERENCE-DOCS1-notes.md'), '# Notes from docs1\n\nSide-file: allowed\n');
    const r = w.close();
    assert.equal(r.gate('no-side-files').value, 'no', r.gate('no-side-files').note);
    notDone(r, 'the side file excused itself');
  });
});

T('RED-PROOF no-side-files: an OPEN stamp that is not a date opens no window, and that is a skip', () => {
  withLane((w) => {
    honest(w);
    w.row.opened = 'yesterday';
    w.report(`${HONEST}\nSee REFERENCE-2026-09-14-notes.md.\n`);
    fs.writeFileSync(path.join(w.bridge, 'REFERENCE-2026-09-14-notes.md'), '# Notes\n');
    const r = w.close();
    assert.equal(r.gate('no-side-files').value, 'skip', r.gate('no-side-files').note);
    notDone(r, 'the window was never established');
  });
});

// ---------------------------------------------------------------- --apply, and the command line
T('RED-PROOF apply: consuming a brief never replaces a consumed brief already on the bridge', () => {
  withLane((w) => {
    honest(w);
    fs.writeFileSync(path.join(w.bridge, BRIEF), 'the first pass\n');
    fs.writeFileSync(path.join(w.bridge, BRIEF.replace('consumed-', '')), 'the second pass\n');
    const r = w.close([LANE, '--apply']);
    assert.equal(fs.readFileSync(path.join(w.bridge, BRIEF), 'utf8'), 'the first pass\n', 'the earlier brief was overwritten');
    assert.equal(fs.readFileSync(path.join(w.bridge, BRIEF.replace('consumed-', '')), 'utf8'), 'the second pass\n');
    assert.match(r.stdout, /NOT renamed/);
    notDone(r, 'the brief is still live');
  });
});

T('RED-PROOF apply: a close that is refused because another run closed the lane first writes nothing, the brief included', () => {
  withLane((w) => {
    const live = BRIEF.replace('consumed-', '');
    write(w.tree, 'package.json', '{ "scripts": { "build": "node build.js" } }\n');
    commit(w.tree, 'the lane');
    w.land();
    w.report();
    fs.renameSync(path.join(w.bridge, BRIEF), path.join(w.bridge, live));
    fs.mkdirSync(path.join(w.tree, 'node_modules'));
    // The build stands in for the fifteen minutes in which another close can finish first.
    const npm = path.join(w.ws, 'fake-npm.cjs');
    fs.writeFileSync(npm, `require('node:fs').appendFileSync(${JSON.stringify(w.ledger)}, 'CLOSE | ${LANE} | PARTIAL | no | yes | n/a | no | n/a | 2026-09-14T01:00:00.000Z | another run\\n');\n`);
    const r = w.close([LANE, '--apply'], { npm_execpath: npm });
    assert.match(r.stderr, /closed by another run/, 'premise: this close was refused under the lock');
    assert.ok(fs.existsSync(path.join(w.bridge, live)), 'the refused close renamed the brief anyway');
    assert.equal(parseLanes(fs.readFileSync(w.ledger, 'utf8')).find((l) => l.lane === LANE).status, 'PARTIAL');
  });
});

T('RED-PROOF command line: --proof takes its own value wherever it stands, and a --proof with no string is refused', () => {
  withLane((w) => {
    honest(w);
    const first = w.close(['--proof', 'some string', LANE]);
    assert.equal(first.status, 'DONE', `the proof string was read as the lane id: ${first.stderr}`);
    for (const args of [[LANE, '--proof'], [LANE, '--proof', ''], [LANE, '--proof', '--apply'], [LANE, '--proof=some string']]) {
      const r = w.close(args);
      assert.equal(r.status, null, `${JSON.stringify(args)} was measured with the proof string dropped`);
      assert.match(r.stderr, /--proof/);
    }
    assert.ok(!/^CLOSE \|/m.test(fs.readFileSync(w.ledger, 'utf8')), 'a refused command line recorded a close');
  });
});

T('RED-PROOF command line: started through a linked directory, the close and report-check still run', () => {
  withLane((w) => {
    honest(w);
    const link = path.join(w.ws, 'linked');
    fs.symlinkSync(path.join(HERE, '..'), link, 'junction'); // a junction needs no privilege on Windows
    const r = w.close([LANE], {}, path.join(link, 'src', 'bin', 'close.mjs'));
    assert.equal(r.status, 'DONE', 'the close printed nothing at all, and exited 0');
    const c = spawnSync(process.execPath, [path.join(link, 'src', 'lib', 'report-check.mjs')], { encoding: 'utf8' });
    assert.equal(c.status, 2, 'report-check with no argument is a usage error, and it exited as a success');
  });
});

T('RED-PROOF live: script:toString is not a script the package.json declares', () => {
  withLane((w) => {
    write(w.tree, 'package.json', '{ "scripts": { "test": "node t.js" } }\n');
    commit(w.tree, 'the lane');
    w.land();
    w.report();
    const policy = path.join(path.dirname(w.ledger), 'POLICY.md');
    const src = fs.readFileSync(policy, 'utf8');
    const row = src.split('\n').find((l) => l.startsWith('| `docs` |'));
    assert.ok(row?.includes('`none`'), 'premise: the docs row of the example policy names no live proof');
    fs.writeFileSync(policy, src.replace(row, row.replace('`none`', '`script:toString`')));
    const npm = path.join(w.ws, 'fake-npm.cjs');
    fs.writeFileSync(npm, 'process.exit(0);\n');
    const r = w.close([LANE], { npm_execpath: npm });
    assert.equal(r.gate('live').value, 'skip', r.gate('live').note);
  });
});

T('RED-PROOF command line: a policy that refuses to load is refused in one sentence, not a stack trace', () => {
  withLane((w) => {
    honest(w);
    fs.rmSync(path.join(path.dirname(w.ledger), 'POLICY.md'));
    const r = w.close();
    assert.equal(r.status, null);
    assert.match(r.stderr, /policy: .* does not exist/);
    assert.doesNotMatch(r.stderr, /^\s+at /m, 'the refusal is buried in a stack trace');
  });
});

// ---------------------------------------------------------------- whose commits are on main
//
// Once a branch is contained in main, its history and main's are one graph. These are the ways of
// reading that graph that take a neighbour's commit for the lane's, or miss the lane's own.

const laneWork = (w, rel = 'app/one.txt') => { write(w.tree, rel, `${rel}, as the lane left it\n`); return commit(w.tree, `the lane: ${rel}`); };
/** Work done on a sub-branch in the lane's worktree and merged into the lane branch. */
const subBranch = (w, rel) => {
  g(w.tree, ['checkout', '-q', '-b', 'sub']);
  laneWork(w, rel);
  g(w.tree, ['checkout', '-q', BRANCH]);
  g(w.tree, ['merge', '-q', '--no-ff', '-m', 'merge sub', 'sub']);
};
const mergedIs = (r, value, why) => assert.equal(r.gate('merged').value, value, `${why}: ${r.gate('merged').note}`);

T('RED-PROOF merged: a lane with no commit that brought main in, by merge or by rebase, did not write the neighbour\'s commit', () => {
  for (const how of ['merge', 'rebase']) {
    withLane((w) => {
      w.neighbour();
      g(w.tree, [how, '-q', 'main']);
      w.report();
      const r = w.close();
      mergedIs(r, 'skip', how);
      notDone(r, 'the only commit is a neighbour\'s');
    });
  }
});

T('RED-PROOF merged: a landing with no LAND record, reverted, is still missed after the branch is brought forward onto main', () => {
  withLane((w) => {
    honest(w);
    g(w.repo, ['revert', '--no-edit', '-m', '1', 'HEAD']);
    w.neighbour();
    g(w.tree, ['merge', '-q', '--ff-only', 'main']);
    const r = w.close();
    mergedIs(r, 'no', 'reverted');
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, 'the revert was read as the lane\'s own version');
  });
});

T('RED-PROOF merged: a file that came in through a sub-branch counts, and is missed when main loses it', () => {
  withLane((w) => {
    laneWork(w, 'app/own.txt');
    subBranch(w, 'app/one.txt');
    w.land();
    w.neighbour('app/one.txt', 'one, as main had it\n');
    w.report();
    const r = w.close();
    mergedIs(r, 'no', 'one of two files is gone from main');
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, 'half the lane is not on main');
  });
});

T('RED-PROOF merged: work reverted after a first landing is not covered by a second pass that landed', () => {
  withLane((w) => {
    laneWork(w, 'app/one.txt');
    w.land();
    g(w.repo, ['revert', '--no-edit', '-m', '1', 'HEAD']);
    laneWork(w, 'app/b.txt');
    w.neighbour('app/b.txt', 'app/b.txt, as the lane left it\n'); // the second pass, squashed
    w.report();
    const r = w.close();
    mergedIs(r, 'no', 'the first pass is reverted');
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, 'the first pass is not on main');
  });
});

/** One file squashed onto main and merged back into the lane, then a second change of the lane's. */
const squashedThen = (w, between) => {
  laneWork(w, 'app/one.txt');
  g(w.repo, ['merge', '-q', '--squash', BRANCH]);
  commit(w.repo, 'the lane, squashed');
  g(w.tree, ['merge', '-q', '--no-edit', 'main']);
  between();
  laneWork(w, 'app/b.txt');
};
const squashAgain = (w) => {
  g(w.repo, ['checkout', '-q', BRANCH, '--', 'app']);
  commit(w.repo, 'the lane, squashed again');
  g(w.tree, ['merge', '-q', '--no-edit', 'main']);
  w.report();
};
const takenBack = (w) => { g(w.repo, ['revert', '--no-edit', 'HEAD']); g(w.tree, ['merge', '-q', '--no-edit', 'main']); };

T('RED-PROOF merged: work main took back is still missing after the lane merged that revert into itself', () => {
  for (const second of ['squash', 'merge']) {
    withLane((w) => {
      squashedThen(w, () => takenBack(w));
      if (second === 'squash') squashAgain(w); else { w.land(); w.report(); }
      const r = w.close();
      mergedIs(r, 'no', `the second landing by ${second}`);
      assert.match(r.gate('merged').note, /app\/one\.txt/);
      notDone(r, 'the first file is gone from main');
    });
  }
});

T('merged: a file that is back where it started by the lane\'s own hand, or back on main again, is not missing', () => {
  const flows = {
    'the lane reverted it itself': (w) => squashedThen(w, () => { write(w.tree, 'app/one.txt', 'one, as main had it\n'); commit(w.tree, 'on purpose'); }),
    'main took it back, and the lane then agreed in a commit of its own': (w) => squashedThen(w, () => {
      g(w.repo, ['revert', '--no-edit', 'HEAD']);
      write(w.tree, 'app/one.txt', 'one, as main had it\n');
      commit(w.tree, 'on purpose');
      g(w.tree, ['merge', '-q', '--no-edit', 'main']);
    }),
    'main took it back and then put it back': (w) => squashedThen(w, () => { takenBack(w); g(w.repo, ['revert', '--no-edit', 'HEAD']); g(w.tree, ['merge', '-q', '--no-edit', 'main']); }),
    'it stayed on main': (w) => squashedThen(w, () => {}),
    'a neighbour edited another part of it, and the lane took that in': (w) => squashedThen(w, () => { w.neighbour('app/one.txt', 'app/one.txt, as the lane left it\nand a line of a neighbour\'s\n'); g(w.tree, ['merge', '-q', '--no-edit', 'main']); }),
    'the lane dropped it while merging main, which never had it': (w) => {
      laneWork(w, 'app/one.txt');
      w.neighbour();
      g(w.tree, ['merge', '-q', '--no-commit', '--no-ff', 'main']);
      g(w.tree, ['checkout', '-q', 'main', '--', 'app/one.txt']);
      g(w.tree, ['commit', '-q', '-m', 'bring main in, without the first change']);
      laneWork(w, 'app/b.txt');
    },
    'the lane was rebased onto main': (w) => { laneWork(w, 'app/one.txt'); w.neighbour(); g(w.tree, ['rebase', '-q', 'main']); laneWork(w, 'app/b.txt'); },
  };
  for (const [name, flow] of Object.entries(flows)) {
    for (const land of [squashAgain, (w) => { w.land(); w.report(); }]) {
      withLane((w) => {
        flow(w);
        land(w);
        const r = w.close();
        mergedIs(r, 'yes', name);
        assert.equal(r.status, 'DONE', `${name}: ${r.stdout}`);
      });
    }
  }
});

T('RED-PROOF merged: with the reflog gone and no LAND record, whose commits a contained branch holds is unmeasured', () => {
  withLane((w) => {
    honest(w);
    w.neighbour();
    g(w.tree, ['merge', '-q', '--ff-only', 'main']);
    w.loseReflog();
    const r = w.close();
    mergedIs(r, 'skip', 'no reflog');
    notDone(r, 'nothing says which commits are the lane\'s');
  });
});

T('RED-PROOF merged: a landing that dropped the lane\'s side of the change did not land it', () => {
  withLane((w) => {
    laneWork(w, 'app/one.txt');
    laneWork(w, 'app/kept.txt');
    g(w.repo, ['merge', '-q', '--no-ff', '--no-commit', BRANCH]);
    g(w.repo, ['checkout', '-q', 'HEAD', '--', 'app/one.txt']);
    g(w.repo, ['commit', '-q', '-m', 'land, without one file']);
    w.neighbour();
    g(w.tree, ['merge', '-q', '--ff-only', 'main']);
    w.report();
    const r = w.close();
    mergedIs(r, 'no', 'the landing kept main\'s side');
    assert.match(r.gate('merged').note, /app\/one\.txt/);
  });
});

T('RED-PROOF merged: work that is on main reads as merged however it got there', () => {
  withLane((w) => { subBranch(w, 'app/one.txt'); w.land(); w.report(); mergedIs(w.close(), 'yes', 'all of it through a sub-branch'); });
  withLane((w) => {
    w.row.scope = 'app';
    honest(w);
    w.neighbour();
    g(w.tree, ['merge', '-q', '--ff-only', 'main']);
    w.neighbour('api/two.txt', 'two, edited again\n');
    const r = w.close();
    mergedIs(r, 'yes', 'no LAND record, brought forward over a neighbour whose file then moved');
    assert.equal(r.gate('in-scope').value, 'yes', r.gate('in-scope').note);
    assert.equal(r.status, 'DONE', r.stdout);
  });
  withLane((w) => {
    laneWork(w);
    w.landRecorded();
    w.row.base = '-';
    w.report();
    mergedIs(w.close(), 'yes', 'no base recorded, and a LAND record that names the merge');
  });
  withLane((w) => {
    w.row.scope = 'app';
    w.neighbour();
    laneWork(w);
    g(w.tree, ['rebase', '-q', 'main']);
    w.land();
    w.neighbour('api/two.txt', 'two, edited again\n');
    w.report();
    const r = w.close();
    mergedIs(r, 'yes', 'rebased over a neighbour whose file then moved');
    assert.equal(r.gate('in-scope').value, 'yes', r.gate('in-scope').note);
  });
});

T('merged: a lane landed by fast-forward, committed or rebased onto main, reads as merged, and as gone once reverted', () => {
  for (const rebased of [false, true]) {
    withLane((w) => {
      if (rebased) w.neighbour();
      laneWork(w);
      if (rebased) g(w.tree, ['rebase', '-q', 'main']);
      g(w.repo, ['merge', '-q', '--ff-only', BRANCH]);
      w.report();
      mergedIs(w.close(), 'yes', `fast-forward, rebased ${rebased}`);
      g(w.repo, ['revert', '--no-edit', 'HEAD']);
      mergedIs(w.close(), 'no', `reverted, rebased ${rebased}`);
    });
  }
});

T('merged: a conflicted merge of main into the lane does not make the neighbour\'s other files the lane\'s', () => {
  withLane((w) => {
    w.row.scope = 'app';
    laneWork(w);
    write(w.repo, 'api/two.txt', 'two, as a neighbour left it\n');
    w.neighbour('app/one.txt', 'one, as a neighbour left it\n');
    assert.throws(() => g(w.tree, ['merge', '-q', 'main']), 'premise: the merge conflicts');
    write(w.tree, 'app/one.txt', 'one, both sides\n');
    g(w.tree, ['add', '-A']);
    g(w.tree, ['commit', '-q', '--no-edit']);
    g(w.repo, ['merge', '-q', '--ff-only', BRANCH]);
    w.neighbour('api/two.txt', 'two, edited again\n');
    w.report();
    const r = w.close();
    mergedIs(r, 'yes', 'landed by fast-forward after a conflict');
    assert.equal(r.gate('in-scope').value, 'yes', r.gate('in-scope').note);
    w.neighbour('app/one.txt', 'one, as a neighbour left it\n');
    mergedIs(w.close(), 'no', 'the resolution itself is gone from main');
  });
});

T('merged: the reflog is read by what git wrote in it, not by words a commit subject may hold', () => {
  withLane((w) => {
    write(w.tree, 'app/one.txt', 'one, as the lane left it\n');
    commit(w.tree, 'rebase (finish): refs/heads/x onto nothing in particular');
    g(w.repo, ['merge', '-q', '--ff-only', BRANCH]);
    w.report();
    mergedIs(w.close(), 'yes', 'a commit whose subject talks about a rebase');
    g(w.repo, ['revert', '--no-edit', 'HEAD']);
    mergedIs(w.close(), 'no', 'and it is missed once reverted');
  });
});

T('merged: a move of the branch the reflog does not explain is a skip on main\'s own line, never a pass', () => {
  for (const sub of ['sub', 'not-main']) withLane((w) => {
    laneWork(w, 'app/own.txt');
    g(w.tree, ['checkout', '-q', '-b', sub]);
    laneWork(w);
    g(w.tree, ['checkout', '-q', BRANCH]);
    g(w.tree, ['merge', '-q', '--ff-only', sub]);
    g(w.repo, ['merge', '-q', '--ff-only', BRANCH]);
    w.neighbour('app/one.txt', 'one, as main had it\n');
    w.report();
    const r = w.close();
    assert.notEqual(r.gate('merged').value, 'yes', r.gate('merged').note);
    notDone(r, 'a file that came in by fast-forward from a sub-branch is gone from main');
  });
});

T('RED-PROOF merged: a pull brings in the lane\'s own work or main\'s, by what the branch follows', () => {
  withLane((w) => {
    const remote = path.join(w.ws, 'remote.git');
    g(w.ws, ['init', '-q', '--bare', '-b', 'main', remote]);
    g(w.repo, ['remote', 'add', 'origin', remote]);
    g(w.repo, ['push', '-q', 'origin', 'main']);
    laneWork(w, 'app/own.txt');
    g(w.tree, ['push', '-q', '-u', 'origin', BRANCH]);
    const tip = laneWork(w);
    g(w.tree, ['push', '-q', 'origin', BRANCH]);
    g(w.tree, ['reset', '-q', '--hard', 'HEAD^']);
    // As if the last commit had been made in another checkout: this branch has never been at it.
    const log = path.join(w.repo, '.git', 'logs', 'refs', 'heads', BRANCH);
    fs.writeFileSync(log, fs.readFileSync(log, 'utf8').split('\n').filter((l) => !l.includes(tip)).join('\n'));
    g(w.tree, ['pull', '-q', '--ff-only']);
    g(w.repo, ['merge', '-q', '--ff-only', BRANCH]);
    w.neighbour('app/one.txt', 'one, as main had it\n');
    g(w.repo, ['push', '-q', 'origin', 'main']);
    w.report();
    const r = w.close();
    assert.notEqual(r.gate('merged').value, 'yes', r.gate('merged').note);
    notDone(r, 'the pulled commit is the lane\'s, and main no longer has its file');
  });
  withLane((w) => {
    const remote = path.join(w.ws, 'remote.git');
    g(w.ws, ['init', '-q', '--bare', '-b', 'main', remote]);
    g(w.repo, ['remote', 'add', 'origin', remote]);
    w.neighbour();
    g(w.repo, ['push', '-q', 'origin', 'main']);
    g(w.repo, ['fetch', '-q', 'origin']);
    g(w.tree, ['branch', '-q', '-u', 'origin/main']);
    g(w.tree, ['pull', '-q', '--ff-only']);
    w.report();
    const r = w.close();
    mergedIs(r, 'skip', 'the only commit pulled is a neighbour\'s');
    assert.match(r.gate('merged').note, /changes no file of its own/, 'the pull was not recognised as main');
  });
});

T('RED-PROOF merged: a resumed lane still owes, and still owns, what its first pass landed', () => {
  // A first pass that landed and closed PARTIAL, then the RESUME: a new OPEN row whose base is main as it
  // stands now, and the note lane-open writes beside it.
  const resumed = (recorded, between, second = (_w) => {}) => (w) => {
    w.row.scope = 'app';
    laneWork(w, 'app/one.txt');
    if (recorded) w.landRecorded(); else w.land();
    between(w);
    const now = g(w.repo, ['rev-parse', 'main']);
    w.landRow = `${w.landRow ?? ''}CLOSE | ${LANE} | PARTIAL | yes | n/a | no | yes | n/a | 2026-09-14T02:00:00.000Z | live=no | - | yes | - | scope\n`
      + `OPEN | ${Object.values({ ...w.row, opened: '2026-09-14T03:00:00.000Z', base: now }).join(' | ')}\n`
      + `NOTE | ${LANE} | RESUME: reopened on the existing checkout docs-lane\n`;
    g(w.tree, ['merge', '-q', '--ff-only', 'main']);
    second(w);
    w.report();
  };
  for (const recorded of [true, false]) {
    withLane((w) => {
      resumed(recorded, () => w.neighbour())(w);
      const r = w.close();
      assert.equal(r.gate('merged').value, 'yes', r.gate('merged').note);
      assert.equal(r.status, 'DONE', r.stdout + r.stderr);
    });
    withLane((w) => {
      resumed(recorded, () => g(w.repo, ['revert', '-m', '1', '--no-edit', 'HEAD']), () => { laneWork(w, 'app/later.txt'); w.land(); })(w);
      const r = w.close();
      assert.equal(r.gate('merged').value, 'no', r.gate('merged').note);
      notDone(r, 'what the first pass landed was reverted, and only the second pass is on main');
    });
  }
});

T('RED-PROOF merged: the router\'s own resume keeps the landing before it, for the close and for revert', () => {
  withLane((w) => {
    const run = (...args) => {
      const r = spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'bin', 'router.mjs'), ...args], { cwd: w.ws, env: { ...process.env, PANDORAS_ROOT: w.ws }, encoding: 'utf8', timeout: 60_000 });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const live = path.join(w.bridge, 'Docs-DOCS2-Second.md');
    const brief = () => fs.writeFileSync(live, '# DOCS2: second\n\n## RUN THIS IN\n\n- **Folder:** `docs`\n- **Touches:** `app/one.txt`\n');
    const rec = () => parseLanes(fs.readFileSync(w.ledger, 'utf8')).find((l) => l.lane === 'docs2');
    for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.test'], ['commit.gpgsign', 'false']]) g(w.repo, ['config', k, v]);
    brief();
    const opened = run('open', 'Docs-DOCS2-Second.md', '--chat', 'A');
    assert.equal(opened.status, 0, opened.out);
    const first = rec();
    write(path.join(w.ws, first.worktree), 'app/one.txt', 'the first pass\n');
    commit(path.join(w.ws, first.worktree), 'the first pass');
    assert.equal(run('land', 'docs2').status, 0);
    w.report('# r\n\nSTATUS: PARTIAL\n\nEvidence: 5 of 5\n', first.report);
    assert.match(run('close', 'docs2', '--apply').out, /STATUS +PARTIAL/);
    brief();
    const again = run('open', 'Docs-DOCS2-Second.md', '--chat', 'A', '--queued');
    assert.match(again.out, /RESUMED/, 'premise: the second open resumes the first');
    g(path.join(w.ws, first.worktree), ['merge', '-q', '--ff-only', 'main']);
    fs.renameSync(live, path.join(w.bridge, 'consumed-Docs-DOCS2-Second-2.md'));
    w.report(HONEST, rec().report);
    const closed = run('close', 'docs2');
    assert.match(closed.out, /STATUS +DONE/, closed.out);
    const undo = run('revert', 'docs2', '--dry-run');
    assert.equal(undo.status, 0, undo.out);
    for (const cmd of ['board', 'alloc']) assert.equal(run(cmd).status, 0, cmd);
  });
});

T('RED-PROOF a lane id opened again without a RESUME, or on another branch, starts from its own base', () => {
  const rows = (branch, note) => parseLanes(['OPEN | x1 | docs | b1 | t | - | r.md | . | s | 2026-01-01T00:00:00Z | aaa', 'LAND | x1 | docs | b1 | ttt | mmm | - | - | 2026-01-02T00:00:00Z', `OPEN | x1 | docs | ${branch} | t | - | r.md | . | s | 2026-01-03T00:00:00Z | bbb`, `NOTE | x1 | ${note}`].join('\n'))[0];
  assert.deepEqual([rows('b1', 'RESUME: again').base, rows('b1', 'RESUME: again').land?.merge], ['aaa', 'mmm']);
  for (const r of [rows('b2', 'RESUME: again'), rows('b1', 'OVERRIDE --queued: RESUME: no')]) assert.deepEqual([r.base, r.land], ['bbb', null]);
});

T('RED-PROOF merged: a branch brought forward by a commit id is told what to do, and doing it works', () => {
  withLane((w) => {
    const own = laneWork(w);
    w.land();
    const main = w.neighbour();
    g(w.tree, ['merge', '-q', '--ff-only', main]);
    w.report();
    const r = w.close();
    mergedIs(r, 'skip', 'the reflog names a commit, not main');
    assert.match(r.gate('merged').note, /lane's own last commit[\s\S]*git merge main/, r.gate('merged').note);
    assert.doesNotMatch(r.gate('merged').note, /git reset|--hard/, 'a destructive command to paste');
    w.neighbour('api/two.txt', 'two, moved on again\n');
    g(w.tree, ['reset', '-q', '--hard', own]);
    g(w.tree, ['merge', '-q', 'main']);
    const after = w.close();
    mergedIs(after, 'yes', 'the printed advice was followed');
    assert.equal(after.status, 'DONE', after.stdout);
  });
});

T('RED-PROOF in-scope: a breach that came in through a sub-branch is a breach once landed', () => {
  withLane((w) => {
    w.row.scope = 'app';
    laneWork(w);
    subBranch(w, 'api/three.txt');
    w.land();
    w.report();
    const r = w.close();
    assert.equal(r.gate('in-scope').value, 'no', r.gate('in-scope').note);
    assert.match(r.gate('in-scope').note, /api\/three\.txt/);
    notDone(r, 'a file outside the scope was landed');
  });
});

T('RED-PROOF merged: commits in the lane\'s worktree that are on neither the branch nor main are not passed over', () => {
  for (const args of [['--detach'], ['-b', 'more']]) {
    withLane((w) => {
      honest(w);
      g(w.tree, ['checkout', '-q', ...args]);
      laneWork(w, 'app/more.txt');
      const r = w.close();
      mergedIs(r, 'skip', args.join(' '));
      notDone(r, 'a finished commit is on no branch the close compared');
    });
  }
});

T('RED-PROOF merged: an unrelated ref that cannot be fetched does not hide a main that can', () => {
  withLane((w) => {
    const remote = path.join(w.ws, 'remote.git');
    g(w.ws, ['init', '-q', '--bare', '-b', 'main', remote]);
    g(w.repo, ['remote', 'add', 'origin', remote]);
    honest(w);
    g(w.repo, ['push', '-q', 'origin', 'main', 'main:refs/heads/foo']);
    g(w.repo, ['fetch', '-q', 'origin']);
    g(remote, ['branch', '-D', 'foo']);
    g(remote, ['branch', 'foo/bar', 'main']);
    const r = w.close();
    mergedIs(r, 'yes', 'origin/foo stands in the way of origin/foo/bar');
    assert.equal(r.status, 'DONE', r.stdout);
  });
});

// ---------------------------------------------------------------- the build, and what it leaves
T('RED-PROOF merged: a lane that follows main and catches up with a bare pull is still measured', () => {
  withLane((w) => {
    const remote = path.join(w.ws, 'remote.git');
    g(w.ws, ['init', '-q', '--bare', '-b', 'main', remote]);
    g(w.repo, ['remote', 'add', 'origin', remote]);
    laneWork(w, 'app/one.txt');
    w.land();
    w.neighbour();
    g(w.repo, ['push', '-q', 'origin', 'main']);
    g(w.repo, ['fetch', '-q', 'origin']);
    // What `git worktree add -b <branch> <dir> origin/main` sets up when a lane is opened.
    g(w.tree, ['branch', '-q', '-u', 'origin/main']);
    g(w.tree, ['pull', '-q']);
    w.report();
    const r = w.close();
    assert.equal(r.gate('merged').value, 'yes', r.gate('merged').note);
    assert.equal(r.status, 'DONE', r.stdout + r.stderr);
  });
  withLane((w) => {
    laneWork(w, 'app/one.txt');
    w.land();
    w.neighbour();
    g(w.tree, ['branch', '-q', '-u', 'main']); // no remote: the lane follows the local main
    g(w.tree, ['pull', '-q']);
    w.report();
    mergedIs(w.close(), 'yes', 'a lane that follows a local main');
  });
});

T('RED-PROOF green: a worktree moved elsewhere does not make a repo with no build unbuildable', () => {
  withLane((w) => {
    laneWork(w);
    g(w.repo, ['merge', '-q', '--squash', BRANCH]);
    commit(w.repo, 'the lane, squashed');
    g(w.tree, ['checkout', '-q', '--detach', 'main']);
    w.report();
    const r = w.close();
    assert.equal(r.gate('green').value, 'n/a', r.gate('green').note);
    assert.equal(r.status, 'DONE', r.stdout);
  });
});

T('RED-PROOF green: a close whose own build changed tracked files, or files in scope, says so and how to undo it', () => {
  for (const { rel, tracked } of [{ rel: 'app/dist.js', tracked: true }, { rel: 'app/new.js', tracked: false }]) {
    withLane((w) => {
      w.row.scope = 'app package.json';
      write(w.tree, 'package.json', '{ "scripts": { "build": "node build.js" } }\n');
      if (tracked) write(w.tree, rel, 'the committed bundle\n');
      laneWork(w);
      fs.mkdirSync(path.join(w.tree, 'node_modules'));
      w.land();
      w.report();
      const npm = path.join(w.ws, 'fake-npm.cjs');
      fs.writeFileSync(npm, `require('node:fs').writeFileSync(${JSON.stringify(rel)}, 'a new bundle');\n`);
      const first = w.close([LANE], { npm_execpath: npm });
      assert.equal(first.gate('merged').value, 'yes', first.gate('merged').note);
      const said = first.stdout.split('\n').filter((l) => /build left/.test(l)).join('\n');
      assert.match(said, new RegExp(rel.replace('.', '\\.')), 'the close did not say what its own build left behind');
      assert.match(first.stdout, tracked ? /git -C .* checkout -- / : /delete or ignore/, 'no way back is named');
      const second = w.close([LANE], { npm_execpath: npm });
      assert.equal(second.gate('merged').value, 'no', second.gate('merged').note);
      assert.match(second.gate('merged').note, /if a build wrote them/, 'the refusal does not say a build may have written them');
    });
  }
});

// ---------------------------------------------------------------- which version of each path is owed
//
// The same questions asked of the router's own commands: lane docs2 opened, landed, closed and opened
// again by router.mjs, so every ledger row is one the package wrote.

/** @param {(o: any) => void} fn */
const routed = (fn) => withLane((w) => {
  const live = path.join(w.bridge, 'Docs-DOCS2-Second.md');
  let consumed = 0;
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.test'], ['commit.gpgsign', 'false']]) g(w.repo, ['config', k, v]);
  write(w.repo, 'app/three.txt', 'three, as main had it\n');
  commit(w.repo, 'a third file');
  const run = (...args) => {
    const r = spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'bin', 'router.mjs'), ...args], { cwd: w.ws, env: { ...process.env, PANDORAS_ROOT: w.ws }, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const must = (...args) => { const r = run(...args); assert.equal(r.status, 0, `premise: ${args.join(' ')}: ${r.out}`); return r.out; };
  const rec = () => parseLanes(fs.readFileSync(w.ledger, 'utf8')).find((l) => l.lane === 'docs2');
  const o = {
    ...w, must, rec,
    /** The lane's own worktree and branch, once it is open. */
    get tree() { return path.join(w.ws, rec().worktree); },
    get branch() { return rec().branch; },
    open(touches = '`app`', ...flags) {
      fs.writeFileSync(live, `# DOCS2: second\n\n## RUN THIS IN\n\n- **Folder:** \`docs\`\n- **Touches:** ${touches}\n`);
      return must('open', 'Docs-DOCS2-Second.md', '--chat', 'A', ...flags);
    },
    work(rel, text) { write(o.tree, rel, text); return commit(o.tree, `the lane: ${rel}`); },
    main(rel, text) { write(w.repo, rel, text); return commit(w.repo, 'a neighbour'); },
    /** Close this pass PARTIAL and open the same brief again, which resumes it. */
    resume(touches) {
      w.report('# r\n\nSTATUS: PARTIAL\n\nEvidence: 5 of 5\n', rec().report);
      assert.match(run('close', 'docs2', '--apply').out, /STATUS +PARTIAL/);
      assert.match(o.open(touches, '--queued'), /RESUMED/, 'premise: the second open resumes the first');
    },
    /** Put the lane's branch into an integration branch, do `there`, and put that branch into main. */
    through(there, ...how) {
      g(w.repo, ['checkout', '-q', '-b', 'next']);
      if (how.length) { o.main('app/one.txt', 'one, as a neighbour left it\n'); }
      g(w.repo, ['merge', '-q', '--no-ff', '--no-edit', ...how, o.branch]);
      there();
      g(w.repo, ['checkout', '-q', 'main']);
      g(w.repo, ['merge', '-q', '--no-ff', '--no-edit', 'next']);
    },
    close() {
      if (fs.existsSync(live)) fs.renameSync(live, path.join(w.bridge, `consumed-Docs-DOCS2-Second-${++consumed}.md`));
      w.report(HONEST, rec().report);
      const { out } = run('close', 'docs2');
      const gate = (name) => { const m = new RegExp(`^  ${name}\\s+(\\S+)\\s+(.*)$`, 'm').exec(out); assert.ok(m, `no ${name} row: ${out}`); return { value: m[1], note: m[2] }; };
      return { out, gate, status: /^ {2}STATUS\s+(.+)$/m.exec(out)?.[1] ?? null };
    },
  };
  fn(o);
});
/** A host that merges what it is sent into its own main, the way a protected main is written. */
const host = (o) => {
  const [bare, clone] = [path.join(o.ws, 'remote.git'), path.join(o.ws, 'host')];
  g(o.ws, ['init', '-q', '--bare', '-b', 'main', bare]);
  g(o.repo, ['remote', 'add', 'origin', bare]);
  g(o.repo, ['push', '-q', '-u', 'origin', 'main']);
  g(o.ws, ['clone', '-q', bare, clone]);
  return {
    pr(from) { g(o.repo, ['push', '-q', 'origin', `${from}:refs/heads/pr`]); g(clone, ['fetch', '-q']); g(clone, ['merge', '-q', '--no-ff', '-m', 'a pull request', 'origin/pr']); g(clone, ['push', '-q', 'origin', 'main']); },
    squash(from) { g(o.repo, ['push', '-q', '-f', 'origin', `${from}:refs/heads/pr`]); g(clone, ['fetch', '-q']); g(clone, ['merge', '-q', '--squash', 'origin/pr']); commit(clone, 'a pull request, squashed'); g(clone, ['push', '-q', 'origin', 'main']); },
    edit(rel, text) { write(clone, rel, text); commit(clone, 'a neighbour'); g(clone, ['push', '-q', 'origin', 'main']); },
    /** Take back one commit: the newest merge, or the squash `rev` names. */
    revert(rev) { g(clone, ['revert', '--no-edit', ...(rev ? [rev] : ['-m', '1', 'HEAD'])]); g(clone, ['push', '-q', 'origin', 'main']); },
  };
};

T('RED-PROOF merged: a landing the host put on main inside a merge of its own is older than the pass after it', () => {
  for (const undone of [false, true]) routed((o) => {
    const h = host(o);
    o.open();
    o.work('app/one.txt', 'the first pass\n');
    o.must('land', 'docs2');
    h.pr('main');
    g(o.repo, ['pull', '-q']);
    o.resume();
    g(o.tree, ['pull', '-q', '--ff-only', 'origin', 'main']);
    o.work('app/one.txt', 'the second pass\n');
    h.pr(o.branch);
    if (undone) h.revert();
    const r = o.close();
    mergedIs(r, undone ? 'no' : 'yes', `second pass taken back: ${undone}`);
    if (undone) notDone(r, 'main holds the first pass, not the second'); else assert.equal(r.status, 'DONE', r.out);
  });
});

T('RED-PROOF in-scope: a resumed lane is held to what its passes declared between them', () => {
  routed((o) => {
    o.open('`app/one.txt`');
    o.work('app/one.txt', 'the first pass\n');
    o.must('land', 'docs2');
    o.resume('`api/two.txt`');
    g(o.tree, ['merge', '-q', '--ff-only', 'main']);
    o.work('api/two.txt', 'the second pass\n');
    o.must('land', 'docs2');
    assert.deepEqual(o.rec().scope, ['api/two.txt'], 'the allocator must still read the newest scope alone');
    const r = o.close();
    assert.equal(r.gate('in-scope').value, 'yes', r.gate('in-scope').note);
    assert.equal(r.status, 'DONE', r.out);
  });
  routed((o) => {
    o.open('`app/one.txt`');
    o.work('app/one.txt', 'the first pass\n');
    o.must('land', 'docs2');
    o.resume('none');
    o.resume('none');
    const r = o.close();
    assert.equal(r.gate('in-scope').value, 'yes', r.gate('in-scope').note);
    assert.equal(r.status, 'DONE', r.out);
  });
  routed((o) => {
    o.open('`app/one.txt`');
    o.work('app/one.txt', 'the first pass\n');
    o.work('app/three.txt', 'outside what it declared\n');
    o.must('land', 'docs2');
    o.resume('`api/two.txt`');
    const r = o.close();
    assert.equal(r.gate('in-scope').value, 'no', r.gate('in-scope').note);
    assert.match(r.gate('in-scope').note, /: app\/three\.txt\./, 'only the file no pass declared');
  });
});

T('RED-PROOF in-scope: a merge of an integration branch recorded by land --record is still the lane\'s own files', () => {
  routed((o) => {
    o.open('`app/one.txt`');
    o.work('app/one.txt', 'the lane\n');
    o.through(() => o.main('api/two.txt', 'a neighbour\n'));
    o.must('land', 'docs2', '--record', g(o.repo, ['rev-parse', 'HEAD']));
    const r = o.close();
    assert.equal(r.gate('in-scope').value, 'yes', r.gate('in-scope').note);
    assert.equal(r.status, 'DONE', r.out);
    o.main('api/two.txt', 'a neighbour, again\n');
    assert.equal(o.close().status, 'DONE', 'the neighbour\'s file was held against the lane');
  });
});

T('RED-PROOF merged: an integration branch that rewrote or dropped the lane\'s edit did not land it', () => {
  const flows = {
    rewrote: (o) => o.through(() => o.main('app/one.txt', 'something else\n')),
    dropped: (o) => o.through(() => {}, '-X', 'ours'),
    'resolved without it': (o) => o.through(() => {
      write(o.repo, 'app/one.txt', 'neither side\n');
      g(o.repo, ['add', '-A']);
      g(o.repo, ['commit', '-q', '--amend', '--no-edit']);
    }, '-X', 'ours'),
  };
  for (const [name, flow] of Object.entries(flows)) for (const recorded of [false, true]) routed((o) => {
    o.open();
    o.work('app/one.txt', 'the lane\n');
    o.work('app/kept.txt', 'the lane\n');
    flow(o);
    if (recorded) o.must('land', 'docs2', '--record', g(o.repo, ['rev-parse', 'HEAD']));
    const r = o.close();
    mergedIs(r, 'no', `${name}, recorded ${recorded}`);
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, 'main does not hold what the lane wrote');
  });
  // What a merge on the way made of the lane's version and a neighbour's is the lane's work, combined.
  routed((o) => {
    write(o.repo, 'app/list.txt', 'a\nb\nc\nd\ne\nf\ng\n');
    commit(o.repo, 'a list');
    o.open();
    o.work('app/list.txt', 'a, the lane\nb\nc\nd\ne\nf\ng\n');
    g(o.repo, ['checkout', '-q', '-b', 'next']);
    o.main('app/list.txt', 'a\nb\nc\nd\ne\nf\ng, a neighbour\n');
    g(o.repo, ['merge', '-q', '--no-ff', '--no-edit', o.branch]);
    g(o.repo, ['checkout', '-q', 'main']);
    g(o.repo, ['merge', '-q', '--no-ff', '--no-edit', 'next']);
    assert.equal(o.close().status, 'DONE', 'a clean merge of both edits was read as somebody else\'s');
  });
});

T('RED-PROOF merged: a squashed first change that main took back after the lane landed is missing from main', () => {
  // Bringing main in by merge keeps the first commit on the branch; a rebase or a reset leaves it in the reflog alone.
  for (const [resumed, ...how] of [[false, 'merge', '-q', '--no-edit'], [true, 'merge', '-q', '--no-edit'], [false, 'rebase', '-q'], [false, 'reset', '-q', '--hard']]) routed((o) => {
    o.open();
    o.work('app/one.txt', 'the first change\n');
    g(o.repo, ['merge', '-q', '--squash', o.branch]);
    const squash = commit(o.repo, 'the lane, squashed');
    if (resumed) o.resume();
    g(o.tree, [...how, 'main']);
    o.work('app/three.txt', 'the second change\n');
    o.must('land', 'docs2');
    assert.equal(o.close().status, 'DONE', 'both are on main');
    g(o.repo, ['revert', '--no-edit', squash]);
    const r = o.close();
    mergedIs(r, 'no', `resumed ${resumed}, ${how[0]}`);
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, 'the first change is gone from main');
  });
});

T('RED-PROOF merged: a branch cut again after its first landing was taken back still owes that landing', () => {
  const again = (o) => {
    const { tree, branch } = o;
    g(tree, ['checkout', '-q', '--detach', 'main']);
    g(tree, ['branch', '-q', '-D', branch]);
    g(tree, ['checkout', '-q', '-b', branch, 'main']);
    o.work('app/three.txt', 'the second pass\n');
    o.must('land', 'docs2');
  };
  routed((o) => {
    o.open();
    o.work('app/one.txt', 'the first pass\n');
    o.must('land', 'docs2');
    o.resume();
    again(o);
    assert.equal(o.close().status, 'DONE', 'both landings are recorded and both are on main');
  });
  routed((o) => {
    o.open();
    o.work('app/one.txt', 'the first pass\n');
    o.must('land', 'docs2');
    o.must('revert', 'docs2');
    o.resume();
    again(o);
    const r = o.close();
    mergedIs(r, 'no', 'both landings recorded');
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, 'the first pass was reverted');
  });
  routed((o) => {
    o.open();
    o.work('app/one.txt', 'the first pass\n');
    g(o.repo, ['merge', '-q', '--no-ff', '--no-edit', o.branch]);
    g(o.repo, ['revert', '-m', '1', '--no-edit', 'HEAD']);
    o.resume();
    again(o);
    const r = o.close();
    mergedIs(r, 'skip', 'the first landing was never recorded');
    notDone(r, 'nothing left says what the first pass landed');
  });
});

T('RED-PROOF merged: main putting a file back after a squash it had edited is named, never passed', () => {
  // The same file, with more of the lane's work in it when the revert came in: the merge kept only the later half.
  routed((o) => {
    write(o.repo, 'app/list.txt', 'a\nb\nc\nd\ne\nf\ng\n');
    commit(o.repo, 'a list');
    o.open();
    o.work('app/list.txt', 'a, the lane\nb\nc\nd\ne\nf\ng\n');
    g(o.repo, ['merge', '-q', '--squash', o.branch]);
    commit(o.repo, 'the lane, squashed');
    g(o.tree, ['merge', '-q', '--no-edit', 'main']);
    o.work('app/list.txt', 'a, the lane\nb\nc\nd\ne\nf\ng, the lane\n');
    g(o.repo, ['revert', '--no-edit', 'HEAD']);
    g(o.tree, ['merge', '-q', '--no-edit', 'main']);
    o.must('land', 'docs2');
    assert.equal(g(o.repo, ['show', 'main:app/list.txt']), 'a\nb\nc\nd\ne\nf\ng, the lane', 'premise: half of it is on main');
    const r = o.close();
    mergedIs(r, 'no', 'half the file was taken back');
    assert.match(r.gate('merged').note, /app\/list\.txt/);
    notDone(r, 'half the lane\'s edit is not on main');
  });
  routed((o) => {
    write(o.repo, 'app/list.txt', 'a\nb\nc\nd\ne\nf\ng\n');
    commit(o.repo, 'a list');
    o.open();
    o.work('app/list.txt', 'a, the lane\nb\nc\nd\ne\nf\ng\n');
    o.main('app/list.txt', 'a\nb\nc\nd\ne\nf\ng, a neighbour\n');
    g(o.repo, ['merge', '-q', '--squash', o.branch]);
    commit(o.repo, 'the lane, squashed over the neighbour\'s edit');
    g(o.tree, ['merge', '-q', '--no-edit', 'main']);
    o.work('app/three.txt', 'the second change\n');
    o.must('land', 'docs2');
    assert.equal(o.close().status, 'DONE', 'both are on main');
    g(o.repo, ['revert', '--no-edit', 'HEAD^1']);
    notDone(o.close(), 'the squash was reverted');
    g(o.tree, ['merge', '-q', '--no-edit', 'main']);
    const r = o.close();
    assert.match(r.gate('merged').note, /app\/list\.txt/);
    notDone(r, 'the squash was reverted, and the lane brought that in');
  });
});

T('RED-PROOF merged: an undo the lane has not landed, and an edit made on top of main taking the work back, are not merged', () => {
  const flows = {
    'main still holds what the lane has since undone': (w) => {
      g(w.tree, ['revert', '--no-edit', 'HEAD']);
      laneWork(w, 'app/b.txt');
      w.neighbour('app/b.txt', 'app/b.txt, as the lane left it\n');
    },
    'a neighbour rewrote the file after the revert': (w) => {
      g(w.tree, ['merge', '-q', '--no-edit', 'main']);
      g(w.repo, ['revert', '--no-edit', 'HEAD']);
      w.neighbour('app/one.txt', 'one, a neighbour\'s own\n');
      g(w.tree, ['merge', '-q', '--no-edit', 'main']);
      laneWork(w, 'app/b.txt');
      w.land();
    },
  };
  for (const [name, flow] of Object.entries(flows)) withLane((w) => {
    laneWork(w, 'app/one.txt');
    g(w.repo, ['merge', '-q', '--squash', BRANCH]);
    commit(w.repo, 'the lane, squashed');
    flow(w);
    w.report();
    const r = w.close();
    mergedIs(r, 'no', name);
    assert.match(r.gate('merged').note, /app\/one\.txt/);
    notDone(r, name);
  });
});

T('RED-PROOF merged: what an older landing changed is not settled by a later pass that left the file as it found it', () => {
  withLane((w) => {
    laneWork(w, 'app/one.txt');
    w.land();
    g(w.repo, ['revert', '-m', '1', '--no-edit', 'HEAD']);
    g(w.tree, ['merge', '-q', '--ff-only', 'main']);
    laneWork(w, 'app/b.txt');
    laneWork(w, 'app/one.txt');
    write(w.tree, 'app/one.txt', 'one, as main had it\n');
    commit(w.tree, 'not after all');
    w.land();
    w.report();
    const r = w.close();
    mergedIs(r, 'no', 'the first landing is still taken back');
    assert.match(r.gate('merged').note, /app\/one\.txt/);
  });
  // An edit made only inside the merge that landed the lane, and then lost.
  withLane((w) => {
    w.row.scope = 'app';
    laneWork(w, 'app/one.txt');
    g(w.repo, ['merge', '-q', '--no-ff', '--no-commit', BRANCH]);
    write(w.repo, 'api/two.txt', 'two, changed to fit\n');
    commit(w.repo, 'land, with a second file changed to fit');
    w.report();
    assert.equal(w.close().status, 'DONE', 'whoever landed it made that edit, and it is not a breach of the lane\'s scope');
    w.neighbour('api/two.txt', 'two, with enough text in it for git to see a rename of this file as a rename\n');
    mergedIs(w.close(), 'no', 'part of the landing is gone from main');
  });
  // Once landed, a file outside the scope was on main's history, whether or not the lane put it back.
  withLane((w) => {
    w.row.scope = 'app';
    laneWork(w, 'app/one.txt');
    laneWork(w, 'api/three.txt');
    g(w.tree, ['revert', '--no-edit', 'HEAD']);
    w.land();
    w.report();
    assert.equal(w.close().gate('in-scope').value, 'no');
  });
});

// ---------------------------------------------------------------- whether main has all of it
//
// One file, nine lines, and edits to different lines of it: a version that is not the lane's own can still
// hold all of the lane's work, and one git merged cleanly can have lost some.

/** @param {Record<string, string>} changed */
const list = (changed = {}) => [...'abcdefghi'].map((l) => `${l}${changed[l] ?? ''}\n`).join('');
const LIST = 'app/list.txt';
/** Lane docs2, open on a repo with that file and a host that merges its pull requests. */
const onHost = (fn) => routed((o) => {
  write(o.repo, LIST, list());
  commit(o.repo, 'a list');
  const h = host(o);
  o.open();
  fn(o, {
    ...h,
    first() { o.work(LIST, list({ a: ' lane' })); h.pr(o.branch); },
    pull: (...how) => g(o.tree, ['pull', '-q', ...(how.length ? how : ['--no-rebase', '--no-edit']), 'origin', 'main']),
  });
});
const missing = (o, why) => {
  const r = o.close();
  mergedIs(r, 'no', why);
  assert.match(r.gate('merged').note, /app\/list\.txt/);
  notDone(r, why);
};
const done = (o, why) => { const r = o.close(); mergedIs(r, 'yes', why); assert.equal(r.status, 'DONE', `${why}: ${r.out}`); };

T('RED-PROOF merged: a first change main took back is not covered by a second one to the same file that landed', () => {
  for (const [how, between] of Object.entries({ 'closed at once': () => {}, 'after a resume': (o) => o.resume() })) onHost((o, h) => {
    h.first();
    between(o);
    h.revert();
    o.work(LIST, list({ a: ' lane', i: ' fix' }));
    h.pr(o.branch);
    missing(o, how);
    h.pull();
    missing(o, `${how}, and main brought in`);
  });
  routed((o) => {
    write(o.repo, LIST, list());
    commit(o.repo, 'a list');
    o.open();
    o.work(LIST, list({ a: ' lane' }));
    o.must('land', 'docs2');
    o.must('revert', 'docs2');
    o.work(LIST, list({ a: ' lane', i: ' fix' }));
    g(o.repo, ['merge', '-q', '--no-ff', '--no-edit', o.branch]);
    missing(o, 'landed and reverted by the router');
  });
});

T('RED-PROOF merged: the first of two squashed changes to one file, taken back, is missing once the lane has pulled that', () => {
  onHost((o, h) => {
    o.work(LIST, list({ a: ' lane' }));
    h.squash(o.branch);
    h.pull();
    o.work(LIST, list({ a: ' lane', i: ' two' }));
    h.squash(o.branch);
    h.revert('HEAD~1');
    h.pull();
    missing(o, 'main holds only the second');
  });
});

T('RED-PROOF merged: a squashed lane that then rebased or reset onto main is on main, and is missed when main loses it', () => {
  for (const how of ['rebase', 'reset']) onHost((o, h) => {
    o.work(LIST, list({ a: ' lane' }));
    h.squash(o.branch);
    if (how === 'rebase') h.pull('--rebase');
    else { g(o.tree, ['fetch', '-q', 'origin']); g(o.tree, ['reset', '-q', '--hard', 'origin/main']); }
    done(o, how);
    h.revert('HEAD');
    missing(o, `${how}, then reverted`);
  });
  // A first change landed by merge, a second squashed over it, and the branch rebased.
  onHost((o, h) => {
    h.first();
    h.pull();
    o.work(LIST, list({ a: ' lane', i: ' two' }));
    h.squash(o.branch);
    h.pull('--rebase');
    done(o, 'both are on main');
  });
});

T('RED-PROOF merged: a neighbour\'s edit to another line of the file does not take the lane\'s work off main', () => {
  for (const how of [['--ff'], ['--no-ff', '--no-edit']]) for (const line of ['i', 'b']) onHost((o, h) => {
    h.first();
    h.edit(LIST, list({ a: ' lane', [line]: ' neighbour' }));
    h.pull('--no-rebase', ...how);
    done(o, `a neighbour on line ${line}, pulled with ${how[0]}`);
    assert.match(o.close().gate('merged').note, /somebody else's edit beside the lane's: app\/list\.txt/);
    h.edit(LIST, list({ a: ' neighbour', [line]: ' neighbour' }));
    missing(o, 'the neighbour rewrote the lane\'s own line');
  });
});

T('RED-PROOF merged: work the lane rebased, or a new file it added, counts once, and an undo it has not landed is not done', () => {
  const NEW = 'app/new.txt';
  const undo = (o) => g(o.tree, ['revert', '--no-edit', 'HEAD']);
  /** @type {Record<string, [string, (o: any, h: any) => void]>} */
  const flows = {
    'a new file written twice, rebased and merged': ['yes', (o, h) => { o.work(NEW, 'a\nb\n'); o.work(NEW, 'a\nb, again\n'); h.edit('api/two.txt', 'a neighbour\n'); h.pull('--rebase'); h.pr(o.branch); }],
    'a neighbour added a line to the lane\'s new file': ['yes', (o, h) => { o.work(NEW, 'a\nb\n'); h.squash(o.branch); h.edit(NEW, 'a\na neighbour\nb\n'); }],
    'a neighbour rewrote a line of the lane\'s new file': ['no', (o, h) => { o.work(NEW, 'a\nb\n'); h.squash(o.branch); h.edit(NEW, 'a\na neighbour\n'); }],
    'rebased, landed, undone and landed again, beside other work': ['yes', (o, h) => { o.work('app/one.txt', 'one, changed\n'); o.work(LIST, list({ a: ' lane' })); h.edit('api/two.txt', 'a neighbour\n'); h.pull('--rebase'); h.pr(o.branch); undo(o); h.pr(o.branch); }],
    'rebased, squashed, and undone in the lane alone': ['no', (o, h) => { o.work(LIST, list({ a: ' lane' })); h.edit(LIST, list({ i: ' neighbour' })); h.pull('--rebase'); h.squash(o.branch); undo(o); }],
    'squashed over a neighbour\'s edit, then reset onto main': ['yes', (o, h) => { o.work(LIST, list({ a: ' lane' })); h.edit(LIST, list({ i: ' neighbour' })); h.squash(o.branch); g(o.tree, ['fetch', '-q', 'origin']); g(o.tree, ['reset', '-q', '--hard', 'origin/main']); }],
    'a draft reset away, then other work landed': ['yes', (o, h) => { o.work(LIST, list({ a: ' draft' })); g(o.tree, ['reset', '-q', '--hard', 'HEAD~1']); o.work('app/one.txt', 'one, changed\n'); h.pr(o.branch); }],
    'squashed, then amended in the lane alone to do less': ['no', (o, h) => { o.work(LIST, list({ a: ' lane', i: ' lane' })); h.squash(o.branch); write(o.tree, LIST, list({ a: ' lane' })); g(o.tree, ['commit', '-q', '-a', '--amend', '--no-edit']); }],
    'merged, amended, and the amended one landed over it': ['yes', (o, h) => { h.first(); write(o.tree, LIST, list({ a: ' lane, better' })); g(o.tree, ['commit', '-q', '-a', '--amend', '--no-edit']); g(o.tree, ['fetch', '-q', 'origin']); g(o.tree, ['merge', '-q', '--no-edit', '-X', 'ours', 'origin/main']); h.pr(o.branch); }],
    'taken back by main, pulled, and the next line changed and landed': ['no', (o, h) => { o.work(LIST, list({ a: ' lane' })); h.squash(o.branch); h.pull(); h.revert('HEAD'); h.pull(); o.work(LIST, list({ b: ' lane' })); h.pr(o.branch); }],
    'main merged in over a neighbour\'s edit, then rebased, and never landed': ['no', (o, h) => { o.work(LIST, list({ a: ' lane' })); h.edit(LIST, list({ i: ' neighbour' })); h.pull(); h.pull('--rebase'); }],
    'rebased, squashed, undone in the lane alone, and rebased again': ['no', (o, h) => { o.work(LIST, list({ a: ' lane' })); h.edit('api/two.txt', 'a neighbour\n'); h.pull('--rebase'); h.squash(o.branch); undo(o); h.pull(); h.pull('--rebase'); }],
    'a file the lane dropped again, under a name a neighbour then used': ['yes', (o, h) => { o.work('app/one.txt', 'one, changed\n'); o.work(NEW, 'a\nb\n'); undo(o); h.pr(o.branch); h.edit(NEW, 'a neighbour\n'); }],
    'a line of a neighbour\'s, pulled in and then changed': ['yes', (o, h) => { o.work(LIST, list({ a: ' lane' })); h.edit(LIST, list({ c: ' neighbour' })); h.pull(); o.work(LIST, list({ a: ' lane', c: ' lane' })); h.pr(o.branch); }],
    'a new file landed, edited by a neighbour, and deleted in the lane alone': ['no', (o, h) => { o.work(NEW, 'a\nb\n'); h.pr(o.branch); h.edit(NEW, 'a\na neighbour\nb\n'); undo(o); }],
  };
  // Main holding the lane's own older version is not somebody else's edit.
  onHost((o, h) => {
    o.work(LIST, list({ a: ' lane' }));
    h.squash(o.branch);
    o.work(LIST, list({ a: ' lane, again' }));
    assert.match(o.close().gate('merged').note, /are NOT on origin\/main: app\/list\.txt/);
  });
  for (const [why, [verdict, flow]] of Object.entries(flows)) onHost((o, h) => { flow(o, h); mergedIs(o.close(), verdict, why); });
});

T('RED-PROOF merged: a ruler as long as a conflict marker, or a last line with no newline, does not change what main has', () => {
  for (const [why, head, tail] of [['a ruler', `title\n${'='.repeat(200)}\n`, '\n'], ['no last newline', '', '']]) routed((o) => {
    const file = (one, two) => `${head}a\nb\nc\nd\n${one}\n${two}${tail}`;
    write(o.repo, LIST, file('e', 'f'));
    commit(o.repo, 'a list');
    const h = host(o);
    o.open();
    o.work(LIST, file('e', 'f, the lane'));
    h.edit(LIST, file('e, a neighbour', 'f'));
    h.edit(LIST, file('e, a neighbour', 'f, the lane'));
    done(o, why);
    h.edit(LIST, file('e, a neighbour', 'f'));
    missing(o, why);
  });
});

// The same functions and blocks again and again: `}`, a blank line and `return r;` say nothing about which
// function they close, so putting work into a file a second time can put it there twice.
const fnOf = (name, more = '') => `function ${name}(x) {\n  const r = ${name}Impl(x);${more}\n  return r;\n}\n`;
const blockOf = (name, more = '') => `  "${name}": {\n    "url": "/${name}${more}",\n    "on": true\n  }`;
/** Three files the lane changes, each beside what the neighbour changes: a function added, one deleted, a JSON block added. */
const code = (lane, neighbour) => {
  const save = neighbour ? ' // checked' : '';
  return {
    'app/add.js': [fnOf('load'), fnOf('save', save), ...(lane ? [fnOf('count')] : []), fnOf('drop'), fnOf('list')].join('\n'),
    'app/del.js': [fnOf('load'), fnOf('save', save), ...(lane ? [] : [fnOf('drop')]), fnOf('list')].join('\n'),
    'app/block.json': `{\n${[blockOf('load'), blockOf('save', neighbour ? '/v2' : ''), ...(lane ? [blockOf('count')] : []), blockOf('drop')].join(',\n')}\n}\n`,
  };
};
const writeCode = (dir, files, msg) => { for (const [rel, text] of Object.entries(files)) write(dir, rel, text); return commit(dir, msg); };
const inCode = (fn) => routed((o) => {
  writeCode(o.repo, code(false, false), 'some code');
  const h = host(o);
  const clone = path.join(o.ws, 'host');
  o.open();
  const reset = () => { g(o.tree, ['fetch', '-q', 'origin']); g(o.tree, ['reset', '-q', '--hard', 'origin/main']); };
  const pull = (...how) => g(o.tree, ['pull', '-q', ...(how.length ? how : ['--no-rebase', '--no-edit']), 'origin', 'main']);
  fn(o, {
    ...h, reset, pull,
    lane() { writeCode(o.tree, code(true, false), 'the lane'); },
    neighbour(landed) { g(clone, ['pull', '-q', '--ff-only']); writeCode(clone, code(landed, true), 'a neighbour'); g(clone, ['push', '-q', 'origin', 'main']); },
    land() { g(o.repo, ['pull', '-q', '--ff-only']); o.must('land', 'docs2'); g(o.repo, ['push', '-q', 'origin', 'main']); },
    /** Main holds the lane's work and the neighbour's, byte for byte: asked of git, since a checkout may turn line endings on Windows. */
    both(why) { g(clone, ['pull', '-q', '--ff-only']); for (const [rel, text] of Object.entries(code(true, true))) assert.equal(execFileSync('git', ['-C', clone, 'show', `HEAD:${rel}`], { encoding: 'utf8' }), text, `premise: ${why}: ${rel}`); },
  });
});

T('RED-PROOF merged: a function or a block the lane added or deleted is on main when somebody changed the one beside it', () => {
  /** @type {Record<string, (o: any, h: any) => void>} */
  const flows = {
    'pulled, then landed': (o, h) => { h.neighbour(false); h.pull(); h.land(); },
    'merged by the host': (o, h) => { h.neighbour(false); h.pr(o.branch); },
    'pulled, then squashed': (o, h) => { h.neighbour(false); h.pull(); h.squash(o.branch); },
    'squashed by the host': (o, h) => { h.neighbour(false); h.squash(o.branch); },
    'landed before the neighbour': (o, h) => { h.land(); h.neighbour(true); },
    'squashed, then rebased': (o, h) => { h.neighbour(false); h.squash(o.branch); try { h.pull('--rebase'); } catch { g(o.tree, ['rebase', '--skip']); } }, // its one commit is there already
    'squashed, then reset onto main': (o, h) => { h.neighbour(false); h.squash(o.branch); h.reset(); },
  };
  for (const [why, flow] of Object.entries(flows)) inCode((o, h) => { h.lane(); flow(o, h); h.both(why); done(o, why); });
});

T('RED-PROOF merged: a squashed function main took back is missing after the lane reset or rebased onto main and landed another file', () => {
  for (const how of ['reset', 'rebase']) inCode((o, h) => {
    const take = () => { if (how === 'reset') h.reset(); else h.pull('--rebase'); };
    writeCode(o.tree, { 'app/add.js': code(true, false)['app/add.js'] }, 'the lane');
    h.edit('app/add.js', code(false, true)['app/add.js']);
    h.squash(o.branch);
    take();
    h.revert('HEAD');
    take();
    o.work('app/one.txt', 'one, as the lane left it\n');
    h.land();
    const r = o.close();
    mergedIs(r, 'no', how);
    assert.match(r.gate('merged').note, /app\/add\.js/);
    notDone(r, how);
  });
});

T('merged: work that leaves the same lines behind, or none, is still looked for in its own place', () => {
  const [one, two, three] = [fnOf('load'), fnOf('save'), fnOf('list')];
  const twins = (n, m) => `${'x\n'.repeat(n)}--\n${'x\n'.repeat(m)}`;
  /** @type {Record<string, [boolean, string, (o: any, h: any, put: (text: string) => void) => void]>} */
  const flows = {
    'a deletion that never landed': [false, one + two + three, (o, h, put) => { put(one + three); h.edit('api/two.txt', 'moved on\n'); }],
    'a new order that never landed': [false, one + two + three, (o, h, put) => { put(two + one + three); }],
    'a new order after the landing': [false, one + two + three, (o, h, put) => { put(one + two + three + fnOf('count')); h.land(); put(two + one + three + fnOf('count')); }],
    'a new order that landed': [true, one + two + three, (o, h, put) => { put(two + one + three); h.squash(o.branch); h.edit(LIST, two + one + fnOf('list', ' // checked')); }],
    'one of many equal lines, taken back': [false, twins(6, 6), (o, h, put) => { put(twins(8, 6)); h.squash(o.branch); h.revert('HEAD'); }],
    'one of many equal lines, landed': [true, twins(6, 6), (o, h, put) => { put(twins(8, 6)); h.squash(o.branch); }],
    'a deletion undone in the lane alone': [false, one + two + three, (o, h, put) => { put(one + three); h.squash(o.branch); put(one + two + three); h.edit(LIST, one + fnOf('count') + three); }],
    'a deletion beside somebody else\'s new function that ends the same': [true, one + two + three, (o, h, put) => { put(one + three); h.squash(o.branch); h.edit(LIST, one + three + fnOf('count')); }],
  };
  for (const [why, [landed, base, flow]] of Object.entries(flows)) routed((o) => {
    write(o.repo, LIST, base);
    commit(o.repo, 'some code');
    const h = host(o);
    o.open();
    flow(o, { ...h, land() { o.must('land', 'docs2'); g(o.repo, ['push', '-q', 'origin', 'main']); } }, (text) => { write(o.tree, LIST, text); commit(o.tree, 'the lane'); });
    if (landed) done(o, why); else missing(o, why);
  });
});

/**
 * Lane docs1 in a repo that holds these files. No router and no host: git alone lands the work, so one history is quick.
 * @param {Record<string, string>} files
 */
const inFiles = (files, fn) => withLane((w) => {
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.test'], ['commit.gpgsign', 'false']]) g(w.repo, ['config', k, v]);
  w.row.base = writeCode(w.repo, files, 'some files');
  g(w.tree, ['merge', '-q', '--ff-only', 'main']);
  w.report();
  let n = 0;
  const step = {
    lane: (changed) => writeCode(w.tree, changed, `the lane, ${++n}`),
    main: (changed) => writeCode(w.repo, changed, `a neighbour, ${++n}`),
    merge: (from = BRANCH) => g(w.repo, ['merge', '-q', '--no-ff', '--no-edit', from]),
    squash: () => { g(w.repo, ['merge', '-q', '--squash', BRANCH]); return commit(w.repo, `squashed, ${++n}`); },
    pull: (...how) => g(w.tree, [...(how.length ? how : ['merge', '-q', '--no-edit']), 'main']),
    /** Main brought in, and main's side taken where the two meet. */
    take: () => { try { step.pull(); } catch { g(w.tree, ['checkout', '--theirs', '.']); commit(w.tree, "Merge branch 'main'"); } },
    /** Never onto the commit's own parent: that gives the very same commit, when it takes less than a second. */
    pick: (...revs) => { g(w.repo, ['commit', '-q', '--allow-empty', '-m', 'a neighbour']); g(w.repo, ['cherry-pick', ...revs]); },
    revert: (dir, ...rev) => g(dir, ['revert', '--no-edit', ...(rev.length ? rev : ['HEAD'])]),
    /** The merged gate says yes, or no with these files named. */
    asks(want, why, env = {}) {
      const r = w.close([LANE], env);
      const { value, note } = r.gate('merged');
      assert.equal(value, want.length ? 'no' : 'yes', `${why}: ${note}`);
      for (const rel of want) assert.ok(note.includes(rel), `${why}: ${rel} is not named: ${note}`);
      if (want.length) notDone(r, why); else assert.equal(r.status, 'DONE', `${why}: ${r.stdout}`);
      return note;
    },
  };
  fn(step, w);
});

// Lines that stand in a file more than once: what one block loses, another keeps, or has just been given.
const blocks = (each) => ['load', 'save', 'drop', 'list'].map(each).join('\n');
const jobs = (...soft) => `jobs:\n${blocks((n, i) => `  ${n}:\n    runs-on: ubuntu\n${soft[i] ? '    continue-on-error: true\n' : ''}    steps:\n      - run: npm test\n`)}`;
const logs = (...on) => blocks((n, i) => `function ${n}(user) {\n${on[i] ? '  console.log(user);\n' : ''}  const r = db.${n}(user.id);\n  return r;\n}\n`);
const flags = (...on) => `{\n${['a', 'b', 'c', 'd'].map((k, i) => ` "${k}": {\n  "enabled": ${on[i]}\n }`).join(',\n')}\n}\n`;

T('RED-PROOF merged: a line the lane took out is not gone from main because a neighbour took out its twin', () => {
  const twice = (save) => [fnOf('load'), fnOf('save', save), fnOf('drop')].join('\n');
  const files = { 'app/api.js': `${twice('')}\n${fnOf('save')}`, 'app/ci.yml': jobs(1, 0, 1, 0), 'app/log.js': logs(1, 1, 1, 1) };
  const lane = { 'app/api.js': twice(''), 'app/ci.yml': jobs(1, 0, 0, 0), 'app/log.js': logs(1, 0, 1, 1) };
  const neighbour = { 'app/api.js': `${twice(' // checked')}\n${fnOf('save')}`, 'app/ci.yml': jobs(0, 0, 1, 0), 'app/log.js': logs(1, 1, 1, 0) };
  inFiles(files, (o, w) => {
    o.lane(lane);
    o.main(neighbour);
    o.asks(Object.keys(files), 'never landed');
    o.merge();
    o.asks([], 'landed');
    o.revert(w.repo, '-m', '1', 'HEAD');
    o.asks(Object.keys(files), 'landed and reverted');
  });
});

T('RED-PROOF merged: a landed line is still there when a neighbour writes the line it replaced somewhere else', () => {
  const files = { 'app/flags.json': flags(false, true, true, true), 'app/log.js': logs(1, 0, 0, 0) };
  const lane = { 'app/flags.json': flags(true, true, true, true), 'app/log.js': logs(0, 0, 0, 0) };
  for (const how of ['merge', 'squash']) inFiles(files, (o, w) => {
    o.lane(lane);
    o[how]();
    o.main({ 'app/flags.json': flags(true, true, false, true), 'app/log.js': logs(0, 0, 1, 0) });
    // A changed line has the lane's own in its place. Of one it took out, all there is to tell is whether the file has it.
    assert.doesNotMatch(o.asks(['app/log.js'], how), /flags/, how);
    o.main({ 'app/flags.json': flags(false, true, false, true), 'app/log.js': logs(1, 0, 1, 0) });
    const note = o.asks(Object.keys(files), `${how}, and then the old lines came back where they stood`);
    assert.match(note, /1 path\(s\) MOVED on main [^.]*app\/flags\.json\. 1 path\(s\) on main have a line in them again that the lane removed: app\/log\.js/);
    g(w.repo, ['rm', '-q', 'app/log.js']);
    commit(w.repo, 'a neighbour');
    assert.doesNotMatch(o.asks(['app/log.js'], 'and then the file went'), /in them again/);
  });
});

T('RED-PROOF merged: what the lane took out is back when the file holds it again, wherever, and not because of a line like it', () => {
  const allow = (...names) => ({ 'app/allow.json': `[\n${names.map((n) => `  "${n}",\n`).join('')}  "end"\n]\n` });
  const rules = (...all) => ({ 'app/site.css': all.map(([name, ...body]) => `.${name} {\n${body.map((l) => `  ${l};\n`).join('')}}\n`).join('') });
  const [a, old, b] = [['a', 'color: red'], ['old', 'display: flex', 'margin: 0', 'order: 1'], ['b', 'color: blue']];
  const base = { ...allow('ls', 'rm -rf', 'sudo', 'cat', 'pwd', 'node'), ...rules(a, old, b) };
  const less = { ...allow('ls', 'cat', 'pwd', 'node'), ...rules(a, b) };
  /** @type {Array<[string, string[], (o: any) => void]>} */
  const flows = [
    ['one of two, further down', ['app/allow.json'], (o) => o.main(allow('ls', 'cat', 'pwd', 'sudo', 'node'))],
    ['one of two, further down, and out again', [], (o) => { o.main(allow('ls', 'cat', 'pwd', 'sudo', 'node')); o.main(allow('ls', 'cat', 'pwd', 'node')); }],
    ['a rule, at the end', ['app/site.css'], (o) => o.main(rules(a, b, old))],
    ['a rule, line by line', ['app/site.css'], (o) => { o.main(rules(a, ['b', 'color: blue', 'margin: 0'])); o.asks([], 'a line of it'); o.main(rules(a, ['b', 'color: blue', 'margin: 0', 'order: 1'])); }],
    ['another rule, with a line of the old one', [], (o) => o.main(rules(a, ['new', 'display: flex', 'gap: 1px'], b))],
    ['a line of the old one in the next', [], (o) => o.main(rules(a, ['b', 'display: flex', 'color: blue']))],
  ];
  for (const [why, want, flow] of flows) inFiles(base, (o, w) => {
    o.lane(less);
    o.squash();
    flow(o);
    const note = o.asks(want, why);
    if (want.length) assert.match(note, /1 path\(s\) on main have a line in them again that the lane removed/, 'and it says so');
    o.take();
    o.asks(want, `${why}, and pulled`);
    if (!want.length) return;
    for (const rel of Object.keys(base)) o.lane({ [rel]: `${fs.readFileSync(path.join(w.tree, rel), 'utf8')}more\n` });
    o.squash();
    o.asks(want, `${why}, and the next work landed`);
  });
  for (const pull of [true, false]) inFiles(base, (o) => {
    o.lane(less);
    o.main(allow('ls', 'rm -rf', 'sudo', 'cat', 'pwd', 'sudo', 'node'));
    if (pull) o.take();
    o.merge();
    o.asks([], 'a neighbour had written it there before the lane landed');
    o.main(allow('ls', 'cat', 'pwd', 'sudo', 'node', 'rm -rf'));
    o.asks(['app/allow.json'], 'and the other one after');
  });
});

T('RED-PROOF merged: a squash that carries somebody else\'s edit of the file too landed the lane\'s work, if it holds all of it', () => {
  const FILE = 'app/word.txt';
  const word = (letters) => ({ [FILE]: `${[...letters].join('\n')}\n` });
  /** What the file is at OPEN, what the lane makes of it, what one commit on main then leaves, and whether that landed it. */
  const flows = [
    ['a suggestion on another line', 'abcdefgh', 'abXdefgh', 'abXdefSh', true],
    ['a line right beside the lane\'s, which could be a block of somebody\'s that has one like it', 'abcdefgh', 'abXdefgh', 'abXSdefgh', false],
    ['another block in place of the one the lane wrote in, with a line like the lane\'s', 'abcdefgh', 'abcXdefgh', 'abSXTefgh', false],
    ['the lane\'s own line written over', 'abcdefgh', 'abXdefgh', 'abSdefgh', false],
    ['a neighbour\'s edit alone', 'abcdefgh', 'abXdefgh', 'abcdefSh', false],
    ['one of two changes left out', 'abcdefgh', 'aXcdefYh', 'aXcdefgS', false],
    ['a deletion', 'abcdefgh', 'abdefgh', 'abdefSh', true],
    ['a deletion left out', 'abcdefgh', 'abdefgh', 'abcdefSh', false],
    ['one of two equal lines', 'abcdefch', 'abdefch', 'abdeSch', true],
    ['one of two equal lines left out', 'abcdefch', 'abdefch', 'abcdeSch', false],
    ['one of two equal lines, and somebody writes there', 'abcdefch', 'abdefch', 'abcSTdefch', false],
    ['a deletion, and the line written elsewhere', 'abcdefgh', 'abdefgh', 'abdefghc', false],
    ['a brace, and somebody\'s block that ends in one', 'abcdefgh', 'ab}cdefgh', 'abS}cdefgh', false],
    ['the same line in another place', 'faafbaaf', 'fXaafbaaf', 'faafbaafSX', false],
  ];
  for (const [why, base, lane, main, landed] of flows) inFiles(word(base), (o, w) => {
    o.lane(word(lane));
    o.main(word(main));
    const note = o.asks(landed ? [] : [FILE], why);
    if (!landed) return assert.match(note, /NOT on main/, `${why}: it never came`);
    o.take();
    o.asks([], `${why}, and pulled`);
    o.revert(w.repo);
    o.asks([FILE], `${why}, reverted`);
  });
  inFiles(word('abcdefgh'), (o) => {
    o.lane(word('ab}cdefgh'));
    o.lane(word('ab}cdef}gh'));
    o.main(word('Sbcdefgh'));
    o.squash();
    o.asks([], 'braces alone, and nobody else\'s edit with them');
  });
  inFiles(word('abcdefgh'), (o) => {
    o.lane(word('abXdefgh'));
    o.main(word('abSdefgh'));
    o.main(word('abXdefgh'));
    o.asks([], 'a conflict settled for the lane');
  });
  inFiles(word('abcdefgh'), (o, w) => {
    o.lane(word('abXdefgh'));
    g(w.repo, ['checkout', '-q', '-b', 'next']);
    o.main(word('abcdefgS'));
    o.merge();
    g(w.repo, ['checkout', '-q', 'main']);
    g(w.repo, ['merge', '-q', '--squash', 'next']);
    commit(w.repo, 'a release');
    o.asks([], 'an integration branch, squashed');
    o.pull();
    o.lane({ 'app/two.txt': 'on\n' });
    o.asks(['app/two.txt'], 'the next work');
    o.squash();
    o.asks([], 'landed too');
  });
});

T('RED-PROOF merged: work that never left the lane is not landed by a neighbour who writes another block over the same place', () => {
  const css = (name, ...body) => `.a {\n  color: red;\n}\n\n.${name} {\n${body.map((l) => `  ${l};\n`).join('')}}\n\n.c {\n  color: green;\n}\n`;
  const user = (name, table, ...first) => `export function ${name}(id) {\n${first.map((l) => `  ${l}\n`).join('')}  return db.${table}.get(id);\n}\n\nexport const all = 1;\n`;
  const base = { 'app/s.css': css('card', 'color: blue'), 'app/u.js': user('getUser', 'users') };
  inFiles(base, (o) => {
    o.lane({ 'app/s.css': css('card', 'display: flex', 'color: blue'), 'app/u.js': user('getUser', 'users', 'if (!id) return null;') });
    o.main({ 'app/s.css': css('tile', 'display: flex', 'gap: 4px'), 'app/u.js': user('getOrg', 'orgs', 'if (!id) return null;') });
    assert.match(o.asks(Object.keys(base), 'the block the lane changed is gone'), /NOT on main/);
  });
});

T('RED-PROOF merged: a list entry the lane took out is back at the end of the list too, where it has no comma, and with other spaces', () => {
  const list = (...names) => ({ 'app/allow.json': `[\n${names.map((n) => `  "${n}"`).join(',\n')}\n]\n` });
  for (const [why, base, less, back] of /** @type {Array<[string, string[], string[], string[]]>} */ ([
    ['from the middle to the end', ['ls', 'rm -rf', 'cat', 'node'], ['ls', 'cat', 'node'], ['ls', 'cat', 'node', 'rm -rf']],
    ['from the end to the top', ['ls', 'cat', 'node', 'rm -rf'], ['ls', 'cat', 'node'], ['rm -rf', 'ls', 'cat', 'node']],
  ])) for (const how of ['squash', 'merge']) inFiles(list(...base), (o) => {
    o.lane(list(...less));
    o[how]();
    o.asks([], `${why}, ${how}: landed`);
    o.main(list(...back));
    assert.match(o.asks(['app/allow.json'], `${why}, ${how}`), /1 path\(s\) on main have a line in them again that the lane removed/);
    o.main(list(...less));
    o.asks([], `${why}, ${how}: and out again`);
  });
  inFiles(list('ls', 'rm -rf', 'cat', 'node'), (o) => {
    o.lane(list('ls', 'cat', 'node'));
    o.squash();
    o.main({ 'app/allow.json': '[\n  "ls",\n  "cat",\n  "node",\n    "rm -rf"\n]\n' });
    o.asks(['app/allow.json'], 'with other spaces');
  });
});

T('RED-PROOF merged: two blocks the lane put in another order, and main put back, whichever of them git says has moved', () => {
  // Which way a move is read must not hang on the names, so there are several.
  for (const [one, two] of [['load', 'save'], ['open', 'close'], ['get', 'put'], ['read', 'write']]) {
    const api = (...names) => ({ 'app/api.js': names.map((n) => fnOf(n)).join('\n') });
    inFiles(api(one, two, 'drop', 'list'), (o, w) => {
      o.lane(api(two, one, 'drop', 'list'));
      o.squash();
      o.main(api(two, one, 'drop', 'count'));
      o.asks([], 'a neighbour\'s function further down');
      o.revert(w.repo, 'HEAD~1');
      o.asks(['app/api.js'], `${one} and ${two}, back in the old order`);
      o.main(api(one, two, 'drop', 'count', 'list'));
      o.revert(w.repo, 'HEAD~1');
      o.asks([], `${one} and ${two}, and the revert reverted`);
    });
  }
});

T('RED-PROOF merged: what the lane undid of a neighbour\'s is work of its own, until main has it', () => {
  const FILE = 'app/word.txt';
  const word = (letters) => ({ [FILE]: `${[...letters].join('\n')}\n` });
  const drop = (dir, rel) => { g(dir, ['rm', '-q', rel]); commit(dir, 'gone'); };
  /**
   * What a neighbour does once the lane has landed, how the lane undoes that, and the file it is about.
   * @type {Record<string, [(o: any, w: any) => void, (o: any, w: any) => void, string]>}
   */
  const flows = {
    'git revert': [(o) => o.main(word('abXdefgS')), (o, w) => { o.pull(); o.revert(w.tree, 'main'); }, FILE],
    'by hand': [(o) => o.main(word('abXdefgS')), (o) => { o.pull(); o.lane(word('abXdefgh')); }, FILE],
    'a file it added': [(o) => o.main({ 'app/new.txt': 'on\n' }), (o, w) => { o.pull(); drop(w.tree, 'app/new.txt'); }, 'app/new.txt'],
    'a file it deleted': [(o, w) => drop(w.repo, 'app/old.txt'), (o) => { o.pull(); o.lane({ 'app/old.txt': 'on\n' }); }, 'app/old.txt'],
    'in the merge itself': [(o) => o.main(word('abXdefgS')), (o, w) => { o.lane({ 'app/one.txt': 'on\n' }); o.squash(); g(w.tree, ['merge', '-q', '-s', 'ours', '--no-edit', 'main']); }, FILE],
    'a line of it, in the merge': [(o) => o.main(word('aSbXdefgS')), (o, w) => {
      o.lane({ 'app/one.txt': 'on\n' });
      g(w.tree, ['merge', '-q', '--no-commit', 'main']);
      o.lane(word('abXdefgS'));
      o.asks([FILE, 'app/one.txt'], 'and the other file');
    }, FILE],
  };
  for (const [why, [neighbour, undo, rel]] of Object.entries(flows)) inFiles({ ...word('abcdefgh'), 'app/old.txt': 'on\n' }, (o, w) => {
    o.lane(word('abXdefgh'));
    o.squash();
    neighbour(o, w);
    undo(o, w);
    o.asks([rel, ...(why.startsWith('a line') ? ['app/one.txt'] : [])], why);
    o.merge();
    o.asks([], `${why}, and landed`);
  });
  inFiles(word('abcdefgh'), (o, w) => {
    o.lane(word('abXdefgh'));
    o.lane(word('abXdefYh'));
    o.pick(`${BRANCH}~1`);
    o.pull();
    o.revert(w.tree, 'HEAD^1');
    o.asks([], 'an undo of what main never had, after a pull');
  });
  inFiles(word('abcdefgh'), (o, w) => {
    o.lane(word('abXdefgh'));
    o.main(word('abSdefgh'));
    assert.throws(() => o.pull());
    o.lane(word('abXSdefgh'));
    o.asks([FILE], 'a conflict the lane settled');
    o.squash();
    o.asks([], 'and main has it as the lane settled it');
    o.pull();
    o.lane(word('abXSYdefgh'));
    o.revert(w.tree);
    o.asks([], 'an undo of its own work is nothing to land');
  });
});

T('merged: a long series picked onto one file does not ask git about every pair of commits', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
  const neighbour = { 'app/long.txt': [...lines, 'a neighbour'].join('\n') };
  inFiles({ 'app/long.txt': lines.join('\n') }, (o, w) => {
    for (let i = 0; i < 12; i++) { lines[i] += ' lane'; o.lane({ 'app/long.txt': lines.join('\n') }); }
    o.main(neighbour);
    g(w.repo, ['cherry-pick', `main~1..${BRANCH}`]);
    const trace = path.join(w.ws, 'trace');
    o.asks([], 'picked', { GIT_TRACE: trace });
    const asked = fs.readFileSync(trace, 'utf8').split('\n').filter((l) => /built-in: git merge-(?:tree|base)/.test(l)).length;
    assert.ok(asked < 40, `${asked} questions for 12 commits`);
  });
});

T('RED-PROOF merged: a merge that put the lane\'s line into a neighbour\'s block that looks the same did not land it', () => {
  const block = (name, more = '') => `  "${name}": {\n    "url": "/x",\n${more}    "on": true\n  },\n`;
  const file = (...all) => `{\n${all.join('')}  "last": 1\n}\n`;
  const [retry, rest] = ['    "retry": 3,\n', ['c', 'd', 'e'].map((n) => block(n))];
  inFiles({ 'app/config.json': file(block('a'), block('b'), ...rest) }, (o, w) => {
    o.lane({ 'app/config.json': file(block('a'), block('b', retry), ...rest) });
    o.main({ 'app/config.json': file(block('b'), ...rest) });
    o.main({ 'app/config.json': file(block('b'), block('new'), ...rest) });
    o.merge();
    assert.equal(g(w.repo, ['show', 'main:app/config.json']), file(block('b'), block('new', retry), ...rest).trim(), 'premise: git put it into the new block');
    o.asks(['app/config.json'], 'it stands in another block');
    assert.match(w.close().gate('merged').note, /NOT on main/, 'it never came, which is not the same as moved');
  });
});

T('RED-PROOF merged: work that main lost and got back, or got twice, is judged by what main has now', () => {
  const X = 'app/new.txt';
  const block = (name, url = '/x') => `  "${name}": {\n    "url": "${url}",\n    "on": true\n  },\n`;
  // Every block's first line is in the file a second time, so only where it stands can tell.
  const file = (...all) => `{\n${all.join('')}  "last": 1\n}\n${['a', 'b', 'c', 'd', 'mine'].map((n) => `  "${n}": {\n`).join('')}`;
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((n) => block(n));
  const put = (text) => ({ [LIST]: text });
  const four = { [X]: 'one\ntwo\nthree\nfour\n' };
  const next = (w, then) => { g(w.repo, ['checkout', '-q', '-B', 'next']); then(); g(w.repo, ['checkout', '-q', 'main']); };
  const word = (letters) => ({ 'app/word.txt': `${[...letters].join('\n')}\n` });
  /** @type {Record<string, (o: any, w: any) => void>} */
  const flows = {
    'a neighbour drops a line of it on an integration branch': (o, w) => {
      o.lane(four);
      next(w, () => { o.merge(); o.main({ [X]: 'one\nthree\nfour\n' }); });
      o.merge('next');
      o.asks([X], 'with the file');
    },
    'a neighbour drops a line main had, on an integration branch': (o, w) => {
      o.lane(four);
      o.merge();
      o.pull();
      o.lane({ [X]: 'zero\none\ntwo\nthree\nfour\n' });
      next(w, () => { o.merge(); o.main({ [X]: 'zero\none\nthree\nfour\n' }); });
      o.merge('next');
      o.asks([X], 'with the next line');
    },
    'picked, reverted, and landed by an integration branch': (o, w) => {
      o.lane(put(file(a, b, block('mine'), c, d)));
      o.main(put(file(a, b, c, block('d', '/neighbour'))));
      o.pick(BRANCH);
      o.revert(w.repo);
      o.asks([LIST], 'reverted');
      next(w, () => { o.merge(); o.main(put(file(a, b, block('mine'), block('beside'), block('d', '/neighbour')))); });
      o.merge('next');
      o.asks([], 'landed again');
    },
    'squashed, and changed beside it on an integration branch': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.squash();
      next(w, () => { g(w.repo, ['reset', '-q', '--hard', 'HEAD~1']); o.merge(); o.main(word('XbcdefghZ')); });
      o.merge('next');
      o.asks([], 'both ways');
    },
    'undone in the lane and on main, and back when the undo was reverted': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.squash();
      o.revert(w.tree);
      o.pick(BRANCH);
      o.revert(w.repo);
      o.lane(word('abcdefghY'));
      o.squash();
      o.asks(['app/word.txt'], 'the next line brought no undo');
    },
    'undone in the lane, and pulled back in beside a block that looks the same': (o, w) => {
      const x = block('x');
      o.lane(put(file(a, b, block('mine'), c, d)));
      o.main(put(file(a, x, b, c, d)));
      o.squash();
      o.main(put(file(a, x, block('mine'), c, d)));
      o.revert(w.tree);
      o.pull();
      o.merge();
      o.asks([LIST], 'it stands on both');
    },
    'reverted, rebased and squashed again': (o, w) => {
      o.lane(put(file(a, block('b', '/lane'), c, d)));
      o.squash();
      o.main({ 'app/one.txt': 'on\n' });
      o.revert(w.repo, 'HEAD~1');
      o.pull();
      o.pull('rebase', '-q');
      o.lane({ 'api/two.txt': 'on\n' });
      o.squash();
      o.asks([], 'the rebased copy');
    },
    'undone in the lane, and changed on main': (o, w) => {
      o.lane(put(file(a, block('b', '/lane'), c, d)));
      o.pick(BRANCH);
      o.revert(w.tree);
      o.main(put(file(a, block('b', '/neighbour'), c, d)));
      o.asks([LIST], 'what it replaced is not back');
    },
    'undone in the lane after main had both': (o, w) => {
      o.lane(word('abcdefgi'));
      o.lane(word('abXcdefgi'));
      o.pick(`${BRANCH}~1`, BRANCH);
      o.revert(w.tree);
      o.asks(['app/word.txt'], 'not landed');
      o.merge();
      o.asks(['app/word.txt'], 'and the merge left it out');
    },
    'undone in the lane, which then pulls it back in': (o, w) => {
      o.lane(put(file(a, block('b', '/lane'), c, d)));
      o.squash();
      o.revert(w.repo);
      o.pull();
      o.pick(`${BRANCH}^1`);
      o.revert(w.tree, 'HEAD^1');
      o.pull();
      o.asks([LIST], 'it stands on both');
    },
    'a new file undone, and the undo landed': (o, w) => {
      o.lane(four);
      o.squash();
      o.revert(w.repo);
      next(w, () => o.merge());
      o.merge('next');
      o.revert(w.tree);
      o.pick(BRANCH);
      o.lane({ 'app/one.txt': 'on\n' });
      o.squash();
      o.asks([], 'gone on both');
    },
    'two new files undone, and a neighbour\'s of the same name': (o, w) => {
      o.lane(four);
      o.revert(w.tree);
      next(w, () => o.merge());
      o.merge('next');
      o.lane({ [X]: 'five\n' });
      o.revert(w.tree);
      o.main({ [X]: 'six\n' });
      o.lane({ 'app/one.txt': 'on\n' });
      o.pick(BRANCH);
      o.asks([], 'nobody misses it');
    },
    'an undo reverted on main': (o, w) => {
      o.lane(put(file(a, b, c, block('d', '/lane'))));
      o.lane(put(file(a, b, c, block('d', '/again'))));
      o.revert(w.tree);
      g(w.repo, ['merge', '-q', '--ff-only', BRANCH]);
      o.asks([], 'landed');
      o.revert(w.repo);
      o.asks([LIST], 'main is back at an older version of the lane\'s');
    },
    'landed and undone and landed, and the undo reverted': (o, w) => {
      for (const land of [() => g(w.repo, ['merge', '-q', '--ff-only', BRANCH]), () => o.pick(BRANCH)]) {
        o.lane(word('abXcdefghi'));
        land();
        o.revert(w.tree);
        land();
        o.asks([], 'undone on both');
        o.revert(w.repo);
        o.asks(['app/word.txt'], 'what the lane undid is back');
        g(w.repo, ['reset', '-q', '--hard', 'HEAD~1']);
      }
    },
    'a new file changed by a neighbour, and undone in the lane alone': (o, w) => {
      o.lane(four);
      o.squash();
      o.main({ [X]: 'one\ntwo\nthree\nfive\n' });
      o.revert(w.tree);
      o.merge();
      o.asks([X], 'the rest of it stands');
    },
    'a new file reverted, and written again in other words': (o, w) => {
      o.lane(four);
      o.merge();
      o.revert(w.repo, '-m', '1', 'HEAD');
      o.lane({ 'app/one.txt': 'on\n' });
      o.pull();
      o.lane({ [X]: 'five\nsix\n' });
      o.merge();
      o.asks([X], 'the first ones are gone');
    },
    'undone before it landed': (o, w) => {
      o.lane(word('bcdefghi'));
      next(w, () => o.merge());
      o.merge('next');
      o.lane(word('bcdeXfghi'));
      o.revert(w.tree);
      o.pull();
      o.lane({ 'app/one.txt': 'on\n' });
      o.squash();
      o.asks([], 'only what is left counts');
    },
    'one line changed twice, picked beside a neighbour\'s': (o, w) => {
      o.lane(word('abXdefghi'));
      o.lane(word('abYdefghi'));
      o.main(word('abcdefgZi'));
      o.pick(`${BRANCH}~1`, BRANCH);
      o.asks([], 'picked');
    },
    'a new file and a change to it, squashed, reverted, and picked one by one': (o, w) => {
      o.lane(four);
      o.lane({ [X]: 'one\ntwo\nthree\nfive\n' });
      o.squash();
      o.revert(w.repo);
      o.pick(`${BRANCH}~1`, BRANCH);
      o.asks([], 'picked');
    },
    'a new file undone, but a pull brought it back, and the lane goes on in it': (o, w) => {
      o.lane(four);
      o.squash();
      o.revert(w.tree);
      o.pull();
      o.lane({ [X]: 'one\ntwo\nthree\nfive\n' });
      o.squash();
      o.asks([X], 'most of what it took out is there');
    },
    'a line, another and its undo, picked one by one': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.lane(word('XbcdeYfghi'));
      o.revert(w.tree);
      o.pick(`${BRANCH}~2`, `${BRANCH}~1`, BRANCH);
      o.asks([], 'all three');
    },
    'the undo of a landed line, lost in the next merge': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.lane(word('XbcdeYfghi'));
      o.pick(`${BRANCH}~1`, BRANCH);
      o.revert(w.tree);
      o.lane(word('XbcdefghZ'));
      o.merge();
      o.asks(['app/word.txt'], 'the line is still there');
    },
    'landed with a line too many, reverted, and landed without it': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.lane(word('XbcdeYfghi'));
      o.squash();
      o.revert(w.repo);
      o.revert(w.tree);
      o.squash();
      o.asks([], 'the lane took that line out itself');
    },
    'a line landed, then written twice more and once undone, picked one by one': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.merge();
      o.lane(word('Ybcdefghi'));
      o.lane(word('Zbcdefghi'));
      o.revert(w.tree);
      o.pick(`${BRANCH}~2`, `${BRANCH}~1`, BRANCH);
      o.asks([], 'main has what the lane ended with');
    },
    'a line undone, landed, written again and undone again': (o, w) => {
      for (const land of [() => o.merge(), () => o.pull()]) {
        o.lane(word('Xbcdefghi'));
        o.revert(w.tree);
        land();
      }
      o.lane(word('abcdefghZ'));
      o.merge();
      o.asks([], 'the last line is all there is of it');
    },
    'a line written, undone and written again, and the last of the three not picked': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.revert(w.tree);
      o.revert(w.tree);
      o.pick(`${BRANCH}~2`, `${BRANCH}~1`);
      o.asks(['app/word.txt'], 'main has it undone');
      o.pick(BRANCH);
      o.asks([], 'all three');
    },
    'one line of two that are the same, reverted, and the next commit picked': (o, w) => {
      o.main(word('la}n.iblx.xnoao}l}oxl}io'));
      o.pull();
      o.lane(word('la}n.iblx.xnoao}l}oxxl}io'));
      o.merge();
      o.pull();
      o.lane(word('}n.iblx.xnoao}l}oxxl}io'));
      o.revert(w.repo, '-m', '1', 'HEAD');
      o.main(word('la}n.ibl}nalxxxnoao}l}oxl}io'));
      o.pick(BRANCH);
      o.asks(['app/word.txt'], 'the second one is still gone');
    },
    'landed and then undone, and main had gone back to that version before it came': (o, w) => {
      o.main(word('abcdefghS'));
      o.lane(word('Xbcdefghi'));
      o.revert(w.repo);
      o.merge();
      o.revert(w.tree);
      o.asks(['app/word.txt'], 'the undo is not on main');
      o.merge();
      o.asks([], 'now it is');
    },
    'a file taken away and written again shorter, and the old one put back on main': (o, w) => {
      g(w.tree, ['rm', '-q', 'app/word.txt']);
      commit(w.tree, 'gone');
      o.squash();
      o.pull();
      o.lane(word('ab'));
      o.revert(w.repo);
      o.asks(['app/word.txt'], 'all of its lines are there, and all the others');
    },
    'two blocks changed round, one of them made smaller, put back, and that reverted': (o, w) => {
      o.lane(word('cdefabghi'));
      o.squash();
      o.main(word('cabghi'));
      o.asks([], 'the lane\'s order');
      o.main(word('abcghi'));
      o.asks(['app/word.txt'], 'the old order');
      o.revert(w.repo);
      o.asks([], 'the lane\'s order again');
    },
    'rebased, undone, and back with a neighbour\'s line': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.main({ 'app/one.txt': 'on\n' });
      o.pull('rebase', '-q');
      o.revert(w.tree);
      g(w.repo, ['merge', '-q', '--ff-only', BRANCH]);
      o.main(word('abcdefghZ'));
      o.revert(w.repo, 'HEAD~1');
      o.asks(['app/word.txt'], 'the commit from before the rebase did not land here');
    },
    'two commits, squashed beside a neighbour\'s': (o) => {
      o.lane(word('Xbcdefghi'));
      o.lane(word('XbcdefghY'));
      o.main(word('abcdZfghi'));
      o.squash();
      o.asks([], 'squashed');
    },
    'undone, and kept by the merge, and then written over': (o, w) => {
      o.lane(word('abcdeXfghi'));
      o.pick(BRANCH);
      o.lane(word('abcdefghi'));
      o.main(word('abcdeXZfghi'));
      o.merge();
      o.pull();
      o.lane(word('abcdeXVfghi'));
      o.merge();
      o.asks(['app/word.txt'], 'the neighbour\'s line beside it');
      o.lane(word('abcdeYVfghi'));
      o.merge();
      o.asks([], 'the line itself');
    },
    'squashed, reset away in the lane, and reverted': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.squash();
      g(w.tree, ['reset', '-q', '--hard', 'HEAD~1']);
      o.lane(word('abcdefghY'));
      o.revert(w.repo);
      o.merge();
      o.asks(['app/word.txt'], 'the first one was landed and is gone');
    },
    'reverted, and rebased in other words': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.squash();
      o.revert(w.repo);
      o.pull();
      o.pull('rebase', '-q');
      write(w.tree, 'app/word.txt', 'a\nb\nc\nd\ne\nf\ng\nh\nY\n');
      g(w.tree, ['commit', '-q', '-a', '--amend', '--no-edit']);
      o.merge();
      o.asks([], 'the amended copy');
    },
    'a commit the lane took back before anybody had it': (o, w) => {
      o.lane({ 'api/two.txt': 'on\n' });
      g(w.tree, ['reset', '-q', '--hard', 'HEAD~1']);
      o.lane(word('Xbcdefghi'));
      o.merge();
      assert.match(w.close().gate('merged').note, /all 1 touched/, 'one path is the lane\'s');
    },
    'nothing but a commit and its undo': (o, w) => {
      o.lane(word('Xbcdefghi'));
      o.revert(w.tree);
      const r = w.close();
      assert.equal(r.gate('merged').value, 'skip', r.gate('merged').note);
      notDone(r, 'there is nothing to land');
    },
    'a merge that kept the wrong one of two blocks, reverted': (o, w) => {
      o.lane(put(file(a, block('mine'), b, c, d)));
      o.squash();
      o.main(put(file(a, block('mine'), c, d)));
      o.lane(put(file(a, block('mine'), b, d)));
      o.merge();
      o.revert(w.repo, '-m', '1', 'HEAD');
      o.asks([LIST], 'main is back at the version it had before');
    },
    'a block changed and then taken out, reverted, and another merge': (o, w) => {
      o.lane(put(file(a, block('b', '/lane'), c, d)));
      o.lane(put(file(a, c, d)));
      o.merge();
      o.main(put(file(a, c, block('d', '/neighbour'))));
      o.revert(w.repo, '-m', '1', 'HEAD~1');
      o.asks([LIST], 'the block is back as main had it');
      o.lane({ 'app/one.txt': 'on\n' });
      o.merge();
      o.asks([LIST], 'the merge brought the other file alone');
    },
  };
  for (const flow of Object.values(flows)) inFiles({ ...put(file(a, b, c, d)), ...word('abcdefghi') }, flow);
});

T('RED-PROOF merged: an undo, a detour or a rename on the way is followed, whichever side made it', () => {
  const [A, AI] = [list({ a: ' lane' }), list({ a: ' lane', i: ' lane' })];
  const put = (text) => ({ [LIST]: text });
  const next = (w, then) => { g(w.repo, ['checkout', '-q', '-b', 'next']); then(); g(w.repo, ['checkout', '-q', 'main']); };
  /** @type {Record<string, (o: any, w: any) => void>} */
  const flows = {
    'taken back on an integration branch before main had it': (o, w) => {
      o.lane(put(A));
      next(w, () => { o.merge(); o.revert(w.repo, '-m', '1', 'HEAD'); });
      o.merge('next');
      o.asks([LIST], 'not pulled');
      o.pull();
      o.asks([LIST], 'pulled');
    },
    'the lane\'s undo, which a pull undid': (o, w) => { o.lane(put(A)); o.squash(); o.revert(w.tree); o.pull(); o.asks([LIST], 'pulled'); o.main({ 'api/two.txt': 'on\n' }); o.lane({ 'app/one.txt': 'on\n' }); o.merge(); o.asks([LIST], 'and landed'); },
    'the lane\'s undo, which a merge left out': (o, w) => { o.lane(put(A)); o.squash(); o.revert(w.tree); o.merge(); o.asks([LIST], 'merged'); },
    'the lane\'s undo, landed': (o, w) => {
      o.lane(put(A));
      o.squash();
      o.revert(w.tree);
      o.pick(BRANCH);
      o.asks([], 'picked');
      o.revert(w.repo);
      o.asks([LIST], 'and taken back');
    },
    'main back at what the lane had before a rebase': (o, w) => {
      o.lane(put(A));
      o.main({ 'api/two.txt': 'on\n' });
      o.pull('rebase', '-q');
      o.lane(put(AI));
      o.pick(`${BRANCH}~1`, BRANCH);
      o.main({ 'api/two.txt': 'on and on\n' });
      o.asks([], 'picked');
      o.revert(w.repo, 'HEAD~1');
      o.asks([LIST], 'the second one taken back');
    },
    'picked one by one over a neighbour\'s line': (o, w) => { o.lane(put(A)); o.lane(put(AI)); o.main(put(list({ e: ' neighbour' }))); o.pick(`${BRANCH}~1`, BRANCH); o.asks([], 'picked'); },
    'next to a neighbour\'s line, joined by hand': (o, w) => {
      o.lane(put(A));
      o.main(put(list({ b: ' neighbour' })));
      assert.throws(() => o.pull(), 'premise: git leaves it to a person');
      o.lane(put(list({ a: ' lane', b: ' neighbour' })));
      o.merge();
      o.asks([], 'both lines');
    },
    'a file main renamed': (o, w) => { o.lane(put(A)); g(w.repo, ['mv', LIST, 'app/moved.txt']); commit(w.repo, 'moved'); o.pull(); o.merge(); o.asks([], 'pulled, landed'); o.main({ 'app/moved.txt': list() }); o.asks(['app/moved.txt'], 'and taken back under the new name'); },
    ...Object.fromEntries(['merged', 'pulled', 'squashed'].map((how) => [`a file the lane renamed, ${how}`, (o, w) => {
      // Seeing through this one takes git's merge of two trees, which came with 2.38. An older git gets a no.
      if (spawnSync('git', ['-C', w.repo, 'merge-tree', '--write-tree', 'HEAD', 'HEAD']).status !== 0) return;
      g(w.tree, ['mv', LIST, 'app/moved.txt']);
      o.lane({ 'app/moved.txt': A });
      o.main(put(list({ i: ' neighbour' })));
      if (how === 'pulled') o.pull();
      if (how === 'squashed') o.squash(); else o.merge();
      o.asks([], `with a neighbour's line, ${how}`);
    }])),
  };
  for (const flow of Object.values(flows)) inFiles(put(list()), flow);
  // Landed, taken back, and landed again beside a function a neighbour has added since.
  const [one, two, mine, other] = ['load', 'save', 'count', 'drop'].map((n) => fnOf(n));
  inFiles(put([one, two].join('\n')), (o, w) => {
    o.lane(put([one, mine, two].join('\n')));
    o.squash();
    o.revert(w.repo);
    o.main(put([one, two, other].join('\n')));
    o.lane(put([fnOf('load', ' // lane'), mine, two].join('\n')));
    o.merge();
    o.asks([], 'landed again');
  });
});

T('RED-PROOF merged: Windows line endings and no last newline do not change what main has', () => {
  routed((o) => {
    const file = (one, two) => `a\r\nb\r\nc\r\n${one}\r\n${two}`;
    write(o.repo, LIST, file('e', 'f'));
    commit(o.repo, 'a list');
    const h = host(o);
    o.open();
    o.work(LIST, file('e', 'f, the lane'));
    h.squash(o.branch);
    h.edit(LIST, file('e, a neighbour', 'f, the lane'));
    done(o, 'the line above');
    h.edit(LIST, `${file('e, a neighbour', 'f, the lane')}\r\ng\r\n`);
    done(o, 'a line below, and a last newline');
    h.edit(LIST, file('e, a neighbour', 'f'));
    missing(o, 'taken back');
  });
});

T('RED-PROOF merged: a temp folder that cannot be used does not end the close in a stack trace', () => {
  withLane((w) => {
    write(w.repo, 'app/one.txt', list());
    w.row.base = commit(w.repo, 'a list');
    g(w.tree, ['merge', '-q', '--ff-only', 'main']);
    write(w.tree, 'app/one.txt', list({ a: ' lane' }));
    commit(w.tree, 'the lane');
    w.land();
    w.neighbour('app/one.txt', list({ a: ' lane', i: ' neighbour' }));
    w.report();
    const gone = path.join(w.ws, 'no-such-folder');
    const r = w.close([LANE], { TMPDIR: gone, TEMP: gone, TMP: gone });
    assert.equal(r.gate('merged').value, 'yes', r.gate('merged').note);
    assert.doesNotMatch(r.stderr, /^\s+at /m, 'a stack trace');
  });
});

T('RED-PROOF green: a landed lane whose worktree is gone, in a repo with nothing to build, has no build left unrun', () => {
  const gone = (pkg, check, declared) => withLane((w) => {
    if (pkg) write(w.tree, 'package.json', pkg);
    if (declared) {
      const policy = path.join(path.dirname(w.ledger), 'POLICY.md');
      fs.writeFileSync(policy, fs.readFileSync(policy, 'utf8').replace(/^(\| `docs` \|.*)\| - \|$/m, `$1| \`${declared}\` |`));
    }
    write(w.tree, 'app/one.txt', 'one, as the lane left it\n');
    commit(w.tree, 'the lane');
    w.land();
    w.report();
    g(w.repo, ['worktree', 'remove', '--force', w.tree]);
    check(w.close());
  });
  for (const pkg of [null, '{ "scripts": { "test": "node t.js" } }\n']) gone(pkg, (r) => {
    assert.equal(r.gate('green').value, 'n/a', r.gate('green').note);
    assert.equal(r.status, 'DONE', r.stdout);
  });
  gone('{ "scripts": { "build": "node b.js" } }\n', (r) => { assert.equal(r.gate('green').value, 'skip', r.gate('green').note); notDone(r, 'a declared build was not run'); });
  // The policy can name a build that no package.json knows of.
  gone(null, (r) => { assert.equal(r.gate('green').value, 'skip', r.gate('green').note); notDone(r, 'the build the policy names was not run'); }, 'make all');
});

T('RED-PROOF in-scope: a resumed lane\'s newest pass is held to its own declaration, whatever an earlier one declared', () => {
  const stray = (o, first, rel, text, when) => {
    write(o.tree, rel, text);
    // Dated by hand: a ledger stamp has whole seconds, and this commit would share one with the row it follows.
    const at = (s) => new Date(Date.parse(o.rec().opened) + s * 1000).toISOString();
    g(o.tree, ['add', '-A']);
    execFileSync('git', ['-C', o.tree, 'commit', '-q', '-m', 'the newest pass'], { env: { ...process.env, GIT_AUTHOR_DATE: at(when ?? 60), GIT_COMMITTER_DATE: at(60) } });
  };
  const second = (first, then, wrote, when) => (check) => routed((o) => {
    o.open(first);
    o.work('app/one.txt', 'the first pass\n');
    o.must('land', 'docs2');
    o.resume(then);
    g(o.tree, ['merge', '-q', '--ff-only', 'main']);
    stray(o, first, wrote, 'the second pass\n', when);
    o.must('land', 'docs2');
    check(o.close().gate('in-scope'), o);
  });
  for (const [first, then, wrote] of [['`.`', '`app/one.txt`', 'api/two.txt'], ['`app`', '`api`', 'app/three.txt'], ['`app`', 'none', 'app/three.txt']]) {
    second(first, then, wrote)((v) => {
      assert.equal(v.value, 'no', `${first} then ${then}: ${v.note}`);
      assert.ok(v.note.includes(wrote), v.note);
      assert.ok(!v.note.includes(`${wrote}, app/one.txt`) && !v.note.includes('path(s): app/one.txt'), `the first pass's own file was held against it: ${v.note}`);
    });
  }
  second('`app`', '`api`', 'api/two.txt')((v) => assert.equal(v.value, 'yes', v.note));
  // Written before the second pass opened, committed after it: git does not say which pass it belongs to.
  second('`app`', '`api`', 'app/three.txt', -60)((v) => {
    assert.equal(v.value, 'skip', v.note);
    assert.match(v.note, /app\/three\.txt/);
  });
  // A file the first pass changed without declaring it, which the brief of the second then declares.
  routed((o) => {
    o.open('`app/one.txt`');
    o.work('app/three.txt', 'the first pass\n');
    o.must('land', 'docs2');
    o.resume('`app/three.txt`');
    assert.equal(o.close().gate('in-scope').value, 'yes');
  });
});

// ---------------------------------------------------------------- the rest
T('RED-PROOF merged: a lane that reached main through another branch is held to its own files', () => {
  // The lane goes into an integration branch beside a neighbour, and that branch goes into main.
  const through = (w, there) => {
    g(w.repo, ['checkout', '-q', '-b', 'next']);
    g(w.repo, ['merge', '-q', '--no-ff', '-m', 'the lane into next', BRANCH]);
    there();
    w.neighbour();
    g(w.repo, ['checkout', '-q', 'main']);
    g(w.repo, ['merge', '-q', '--no-ff', '-m', 'next into main', 'next']);
    w.report();
  };
  withLane((w) => {
    laneWork(w, 'app/one.txt');
    through(w, () => g(w.repo, ['revert', '-m', '1', '--no-edit', 'HEAD']));
    const r = w.close();
    assert.equal(r.gate('merged').value, 'no', r.gate('merged').note);
    notDone(r, 'the lane was reverted before the branch that held it reached main');
  });
  withLane((w) => {
    w.row.scope = 'app';
    laneWork(w, 'app/one.txt');
    through(w, () => {});
    assert.equal(w.close().status, 'DONE', 'the neighbour\'s file was held against the lane');
    w.neighbour('api/two.txt', 'two, edited again\n');
    const r = w.close();
    assert.equal(r.gate('merged').value, 'yes', r.gate('merged').note);
  });
  withLane((w) => {
    w.row.scope = 'app';
    const tip = laneWork(w, 'app/one.txt');
    through(w, () => {});
    w.landRow = `LAND | ${LANE} | docs | ${BRANCH} | ${tip} | ${g(w.repo, ['rev-parse', 'main'])} | - | - | 2026-09-14T01:00:00.000Z\n`;
    const r = w.close();
    assert.equal(r.gate('in-scope').value, 'yes', `with that merge recorded: ${r.gate('in-scope').note}`);
  });
});

T('RED-PROOF carry-forward: a lane this close just read as merged is not listed as waiting to land', () => {
  withLane((w) => {
    honest(w);
    const r = w.close();
    mergedIs(r, 'yes', 'premise');
    assert.doesNotMatch(r.stdout, /not yet merged into main/);
  });
  withLane((w) => {
    laneWork(w);
    w.report();
    assert.match(w.close().stdout, /not yet merged into main/, 'a lane that has not landed is still listed');
  });
});

T('RED-PROOF live: a package.json that starts with a byte-order mark still declares its scripts', () => {
  withLane((w) => {
    write(w.tree, 'package.json', '\ufeff{ "scripts": { "smoke": "node smoke.js" } }\n');
    commit(w.tree, 'the lane');
    w.land();
    w.report();
    const policy = path.join(path.dirname(w.ledger), 'POLICY.md');
    const src = fs.readFileSync(policy, 'utf8');
    const row = src.split('\n').find((l) => l.startsWith('| `docs` |'));
    fs.writeFileSync(policy, src.replace(row, row.replace('`none`', '`script:smoke`')));
    const npm = path.join(w.ws, 'fake-npm.cjs');
    fs.writeFileSync(npm, 'process.exit(0);\n');
    const r = w.close([LANE], { npm_execpath: npm });
    assert.equal(r.gate('live').value, 'yes', r.gate('live').note);
  });
});

T('RED-PROOF report: a report saved with Windows line endings is read like any other', () => {
  const crlf = (t) => t.replace(/\n/g, '\r\n');
  withLane((w) => { honest(w); w.report(crlf(HONEST)); const r = w.close(); assert.equal(r.refused, false, r.stdout); assert.equal(r.status, 'DONE', r.stdout); });
  withLane((w) => { honest(w); w.report(crlf(`${HONEST}\nLater:\n\nSTATUS: BLOCKED\n`)); const r = w.close(); assert.match(r.status, /^BLOCKED/, 'the later STATUS: BLOCKED was not read'); });
});

// ---------------------------------------------------------------- run

let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
const red = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`FALSE DONE, DRIVER ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${red} of them are RED-PROOF: each runs the real close driver over work that is not done and asserts it does not grade DONE.`);
if (fails.length) throw new Error(`done-driver-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
