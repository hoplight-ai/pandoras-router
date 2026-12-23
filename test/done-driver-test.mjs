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
      report(text = HONEST, name = REPORT) { fs.writeFileSync(path.join(bridge, name), text); },
      close(args = [LANE], env = {}, script = CLOSE) {
        if (!fs.readFileSync(w.ledger, 'utf8').includes(`OPEN | ${LANE} |`)) {
          fs.appendFileSync(w.ledger, `OPEN | ${Object.values(w.row).join(' | ')}\n`);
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
