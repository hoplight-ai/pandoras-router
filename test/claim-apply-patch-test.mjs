#!/usr/bin/env node
// claim-apply-patch-test.mjs — `pandoras-router apply` against a real throwaway git repository.
// test/apply-atomic-test.mjs drives the replacement order with fakes; this drives the command.
//
//   node test/claim-apply-patch-test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { replaceFromIndex } from '../src/lib/atomic.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

/** A repo with a.txt, b.txt and sub/c.txt committed. `make` edits it, the edit becomes fix.patch, and the tree is reset. */
function withRepo(make, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-apply-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8', stdio: 'pipe' });
  const at = (...p) => path.join(dir, ...p);
  const read = (...p) => fs.readFileSync(at(...p), 'utf8');
  const apply = ({ patch = 'fix.patch', cwd = dir, preload = null } = {}) => {
    const env = { ...process.env };
    delete env.PANDORAS_REPO;
    const r = spawnSync(process.execPath, preload
      ? ['--import', pathToFileURL(preload).href, path.join(REPO, 'src', 'bin', 'apply-atomic.mjs'), patch]
      : [path.join(REPO, 'src', 'bin', 'router.mjs'), 'apply', patch], { cwd, env, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    fs.mkdirSync(at('sub'));
    fs.writeFileSync(at('a.txt'), 'a1\na2\n');
    fs.writeFileSync(at('b.txt'), 'b1\nb2\n');
    fs.writeFileSync(at('sub', 'c.txt'), 'c1\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    make({ at, git });
    git('add', '-A');
    const patch = git('diff', '--cached', '-M');
    git('reset', '-q', '--hard');
    git('clean', '-fdq');
    fs.writeFileSync(at('fix.patch'), patch);
    const status = () => git('status', '--porcelain').split('\n').filter((l) => l && !l.endsWith('fix.patch'));
    fn({ at, git, read, apply, status });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

T('RED-PROOF apply leaves files the patch does not touch alone, including one staged and then edited again', () => {
  withRepo(({ at }) => fs.writeFileSync(at('a.txt'), 'A1\na2\n'), ({ at, git, read, apply }) => {
    fs.writeFileSync(at('b.txt'), 'staged\n');
    git('add', 'b.txt');
    fs.writeFileSync(at('b.txt'), 'staged\nnot saved anywhere else\n');
    const r = apply();
    assert.equal(r.status, 0, r.out);
    assert.equal(read('b.txt'), 'staged\nnot saved anywhere else\n', 'b.txt is not in the patch and its unstaged edit was overwritten');
    assert.equal(read('a.txt'), 'A1\na2\n');
  });
});

T('RED-PROOF apply refuses a target with uncommitted edits when the patch has no `diff --git` line', () => {
  withRepo(({ at }) => fs.writeFileSync(at('a.txt'), 'a1\na2\n1\n2\n3\n4\n5\n'), ({ at, git, read, apply }) => {
    fs.writeFileSync(at('a.txt'), '1\n2\n3\n4\n5\n6\n7\n8\n9\n');
    git('commit', '-q', '-am', 'longer');
    fs.writeFileSync(at('fix.patch'), '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n-1\n+ONE\n 2\n 3\n');
    fs.writeFileSync(at('a.txt'), '1\n2\n3\n4\n5\n6\n7\n8\n9\nnot saved anywhere else\n');
    const r = apply();
    assert.match(read('a.txt'), /not saved anywhere else/, 'the uncommitted line was overwritten');
    assert.notEqual(r.status, 0);
    assert.match(r.out, /REFUSED[\s\S]*a\.txt/);
  });
});

T('RED-PROOF apply finishes a patch that renames, deletes, and adds in a new directory: disk and index agree afterwards', () => {
  withRepo(({ at }) => {
    fs.renameSync(at('b.txt'), at('moved.txt'));
    fs.rmSync(at('sub', 'c.txt'));
    fs.mkdirSync(at('new', 'deep'), { recursive: true });
    fs.writeFileSync(at('new', 'deep', 'caf\u00e9 menu.txt'), 'x\n');
  }, ({ at, git, apply, status }) => {
    const r = apply();
    assert.equal(r.status, 0, r.out);
    assert.ok(!fs.existsSync(at('b.txt')), 'the old name of a renamed file is gone');
    assert.ok(!fs.existsSync(at('sub', 'c.txt')), 'a deleted file is gone');
    assert.ok(fs.existsSync(at('new', 'deep', 'caf\u00e9 menu.txt')));
    assert.deepEqual(status().filter((l) => l[1] !== ' '), [], 'nothing differs between the disk and the index');
    git('commit', '-q', '-m', 'done');
  });
});

T('RED-PROOF apply works from a subdirectory of the repository, writing where git says the file is', () => {
  withRepo(({ at }) => fs.writeFileSync(at('sub', 'c.txt'), 'C1\n'), ({ at, read, apply }) => {
    fs.copyFileSync(at('fix.patch'), at('sub', 'fix.patch'));
    const r = apply({ cwd: at('sub') });
    assert.equal(r.status, 0, r.out);
    assert.equal(read('sub', 'c.txt'), 'C1\n');
  });
});

T('RED-PROOF apply takes an absolute patch path, and refuses a directory that is not a repository, without a stack trace', () => {
  withRepo(({ at }) => fs.writeFileSync(at('a.txt'), 'A1\na2\n'), ({ at, read, apply }) => {
    const r = apply({ patch: at('fix.patch') });
    assert.doesNotMatch(r.out, /\n\s+at /, 'a stack trace for an absolute path');
    assert.equal(r.status, 0, r.out);
    assert.equal(read('a.txt'), 'A1\na2\n');
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-norepo-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a1\n');
    fs.writeFileSync(path.join(dir, 'fix.patch'), '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a1\n+A1\n');
    const r = spawnSync(process.execPath, [path.join(REPO, 'src', 'bin', 'apply-atomic.mjs'), 'fix.patch'], { cwd: dir, env: { ...process.env, PANDORAS_REPO: dir, GIT_CEILING_DIRECTORIES: path.dirname(dir) }, encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /REFUSED/);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

T('RED-PROOF a refused apply leaves the index as it found it, so following the advice to run it again works', () => {
  withRepo(({ at }) => { fs.writeFileSync(at('a.txt'), 'A1\na2\n'); fs.writeFileSync(at('z.txt'), 'z\n'); }, ({ at, read, apply, status }) => {
    // A directory standing where z.txt's temporary sibling goes: the write phase fails.
    fs.mkdirSync(at('z.txt.atomic-tmp'));
    fs.writeFileSync(at('z.txt.atomic-tmp', 'x'), '');
    const first = apply();
    assert.notEqual(first.status, 0);
    assert.equal(read('a.txt'), 'a1\na2\n', 'nothing was replaced');
    assert.deepEqual(status().filter((l) => !l.startsWith('??')), [], 'nothing is left staged');
    fs.rmSync(at('z.txt.atomic-tmp'), { recursive: true });
    const second = apply();
    assert.equal(second.status, 0, second.out);
  });
});

T('RED-PROOF apply gives a new script the executable bit its patch carries', () => {
  if (process.platform === 'win32') return; // no mode bits to carry
  withRepo(({ at }) => fs.writeFileSync(at('run.sh'), '#!/bin/sh\n', { mode: 0o755 }), ({ at, apply, status }) => {
    const r = apply();
    assert.equal(r.status, 0, r.out);
    assert.ok(fs.statSync(at('run.sh')).mode & 0o100, 'run.sh is not executable on disk');
    assert.deepEqual(status().filter((l) => l[1] !== ' '), [], 'nothing differs between the disk and the index');
  });
});

T('RED-PROOF apply refuses a patch that adds a symlink, rather than writing a text file under its name', () => {
  withRepo(() => {}, ({ at, apply, status }) => {
    fs.writeFileSync(at('fix.patch'), 'diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+a.txt\n\\ No newline at end of file\n');
    const r = apply();
    assert.notEqual(r.status, 0, 'reported success');
    assert.match(r.out, /REFUSED[\s\S]*link/);
    assert.deepEqual(status(), []);
  });
});

T('RED-PROOF a rename that fails part-way is reported with what was and was not replaced, and leaves no temporary file', () => {
  const unlinked = [];
  const r = replaceFromIndex({
    files: ['one', 'two', 'three'],
    readStaged: () => Buffer.from('x'),
    statTarget: () => null,
    writeTmp: () => {},
    rename: (tmp, f) => { if (f === 'two') throw new Error('EBUSY: two is open elsewhere'); },
    unlink: (tmp) => unlinked.push(tmp),
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.replaced.map((x) => x.file), ['one']);
  assert.match(r.why, /two/);
  assert.deepEqual(unlinked, ['two.atomic-tmp', 'three.atomic-tmp']);
});

T('a patch that climbs out of the repository, does not apply, or is not a patch is refused and writes nothing', () => {
  withRepo(({ at }) => fs.writeFileSync(at('a.txt'), 'A1\na2\n'), ({ at, read, apply, status }) => {
    const bad = {
      climbs: 'diff --git a/../evil b/../evil\nnew file mode 100644\n--- /dev/null\n+++ b/../evil\n@@ -0,0 +1 @@\n+x\n',
      'second file fails': '--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-a1\n+A1\n a2\n--- a/b.txt\n+++ b/b.txt\n@@ -1,2 +1,2 @@\n-nope\n+X\n b2\n',
      garbage: 'not a patch',
      empty: '',
    };
    for (const [name, text] of Object.entries(bad)) {
      fs.writeFileSync(at('fix.patch'), text);
      const r = apply();
      assert.notEqual(r.status, 0, name);
      assert.match(r.out, /REFUSED/, name);
      assert.deepEqual(status(), [], name);
      assert.equal(read('a.txt'), 'a1\na2\n', name);
    }
    assert.ok(!fs.existsSync(at('..', 'evil')));
  });
});

T('RED-PROOF apply refuses a patch that removes a submodule before it writes anything', () => {
  withRepo(({ at }) => fs.writeFileSync(at('a.txt'), 'A1\na2\n'), ({ at, git, read, apply, status }) => {
    const sha = git('rev-parse', 'HEAD').trim();
    fs.mkdirSync(at('vendored'));
    git('update-index', '--add', '--cacheinfo', `160000,${sha},vendored`);
    git('commit', '-q', '-m', 'add a submodule');
    for (const [name, tail] of [
      ['removed', ''],
      ['replaced by a file', 'diff --git a/vendored b/vendored\nnew file mode 100644\n--- /dev/null\n+++ b/vendored\n@@ -0,0 +1 @@\n+x\n'],
    ]) {
      fs.writeFileSync(at('fix.patch'), `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-a1\n+A1\n a2\n`
        + `diff --git a/vendored b/vendored\ndeleted file mode 160000\nindex ${sha}..${'0'.repeat(40)}\n--- a/vendored\n+++ /dev/null\n@@ -1 +0,0 @@\n-Subproject commit ${sha}\n${tail}`);
      const r = apply();
      assert.equal(read('a.txt'), 'a1\na2\n', `${name}: a.txt was replaced before the submodule stopped it`);
      assert.notEqual(r.status, 0, name);
      assert.match(r.out, /REFUSED[\s\S]*submodule[\s\S]*vendored/, name);
      assert.deepEqual(status(), [], `${name}: nothing is left staged`);
    }
  });
});

T('RED-PROOF apply keeps the file when a patch changes only the case of its name and the disk does not tell the two apart', () => {
  withRepo(({ at }) => fs.writeFileSync(at('a.txt'), 'A1\na2\n'), ({ at, git, apply }) => {
    fs.writeFileSync(at('readme.md'), 'one\ntwo\nthree\nfour\n');
    git('add', 'readme.md');
    git('commit', '-q', '-m', 'readme');
    fs.writeFileSync(at('fix.patch'), 'diff --git a/readme.md b/README.md\nsimilarity index 80%\nrename from readme.md\nrename to README.md\n--- a/readme.md\n+++ b/README.md\n@@ -1,4 +1,4 @@\n-one\n+ONE\n two\n three\n four\n');
    // A disk that ignores case, on any platform: inside this repo every path node touches is folded.
    // (Where the disk really does, the fold changes nothing.)
    const preload = at('.git', 'fold.mjs');
    fs.writeFileSync(preload, `
      import fs from 'node:fs';
      const dir = ${JSON.stringify(path.basename(at('.')))};
      const fold = (p) => {
        const i = typeof p === 'string' ? p.indexOf(dir) : -1;
        return i < 0 ? p : p.slice(0, i + dir.length) + p.slice(i + dir.length).toLowerCase();
      };
      for (const name of ['statSync', 'lstatSync', 'existsSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync']) {
        const real = fs[name];
        fs[name] = (p, ...rest) => real(fold(p), ...rest.map((a, i) => (name === 'renameSync' && i === 0 ? fold(a) : a)));
      }
    `);
    const r = apply({ preload });
    const names = fs.readdirSync(at('.')).filter((f) => f.toLowerCase() === 'readme.md');
    assert.equal(names.length, 1, `the only copy of the file was removed; apply said: ${r.out}`);
    // An older git on a disk that really ignores case refuses this patch itself, and the file stands as it was.
    if (r.status !== 0) { assert.match(r.out, /does not apply cleanly/); return; }
    assert.equal(fs.readFileSync(at(names[0]), 'utf8'), 'ONE\ntwo\nthree\nfour\n');
    assert.doesNotMatch(r.out, /removed: readme\.md/, 'and nothing says it was removed');
  });
});

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
console.log('');
console.log(`APPLY COMMAND ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${tests.filter((t) => t.name.startsWith('RED-PROOF')).length} of them are RED-PROOF: each was watched failing before its fix.`);
if (fails.length) throw new Error(`claim-apply-patch-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
