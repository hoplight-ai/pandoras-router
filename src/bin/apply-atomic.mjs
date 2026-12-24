#!/usr/bin/env node
// @ts-check
// apply-atomic.mjs — apply a git patch to this repo so that every target file is replaced by ONE
// rename and is never truncated in place.
//
// WHY THIS EXISTS. The close path's own modules are loaded at process start by every lane's close.
// `git apply` and `git checkout` rewrite a file in place, so a close that starts during the write
// reads a half-file and dies with a syntax error. The conservative rule — only edit the close path
// when no lane is running — is unusable on a board that is never quiet, so the alternative is
// atomic file replacement. A rename inside one directory is atomic on the common filesystems: a
// process opening the path sees the old bytes or the new bytes, never a mixture.
//
// WHAT IT DOES. `git apply --check`, refuse on any failure. Apply the patch to a COPY of the index
// and diff that copy against the original, which is the exact list of paths the patch changes and is
// not read off the patch's text or out of whatever else happens to be staged. Refuse if any of them
// carries uncommitted edits. `git apply --cached` (index only, the working tree is untouched). For
// every changed path: read the staged blob and write it to `<path>.atomic-tmp` beside the target;
// then, once EVERY temporary sibling exists, rename each one over its target, and last remove the
// paths the patch deletes. The index stays staged, so the commit that follows is `git commit` with
// no `add`. If nothing could be replaced, the patch is taken back out of the index.
//
// THE TWO PHASES ARE NOT DECORATION. An earlier version stat'd the target inside the rename loop
// to copy its mode. `git apply --cached` never creates a working-tree file, so a patch that ADDS
// one had nothing to stat: `fs.statSync` threw ENOENT part-way through, after the files ahead of
// the new one had already been renamed over. Half the close path replaced, half not, and no
// message saying which. A file that is not on disk now takes a default mode instead of a stat
// call, and no rename happens until every replacement has been written. See lib/atomic.mjs for the
// decision and test/apply-atomic-test.mjs for the assertions.
//
// Usage:   pandoras-router apply <patch path, absolute or relative to the repo being patched>
//
// The repo being patched is $PANDORAS_REPO, or the current directory.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { replaceFromIndex, DEFAULT_NEW_MODE } from '../lib/atomic.mjs';

const repo = path.resolve(process.env.PANDORAS_REPO || process.cwd());
if (!process.argv[2]) {
  console.error('usage: pandoras-router apply <patch path, absolute or relative to the repo being patched>');
  process.exit(1);
}
const patch = path.resolve(repo, process.argv[2]);

function refuse(why) {
  console.error(`REFUSED: ${why}`);
  process.exit(2);
}
const said = (e) => String(e.stderr || e.message).trim();
/** git in `dir`, output untrimmed because the -z forms below are read byte for byte. */
const gitIn = (dir, args, env = process.env) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });

// git names every path from the top of the repository, wherever it was run from.
let top;
try {
  top = gitIn(repo, ['rev-parse', '--show-toplevel']).trim();
} catch (e) {
  refuse(`${repo} is not a git working tree, nothing was written.\n${said(e)}`);
}
const git = (args, env) => gitIn(top, args, env);

try {
  git(['apply', '--check', patch]);
} catch (e) {
  refuse(`the patch does not apply cleanly, nothing was written.\n${said(e)}`);
}

/**
 * The paths this patch changes, each with its git modes before and after ('000000' is "not there").
 * Measured by applying it to a scratch copy of the index: reading `diff --git` lines missed a patch
 * that has none and a path with a space in it, and diffing the real index afterwards swept in files
 * somebody had staged earlier, whose newer unstaged edits were then replaced.
 */
function changedPaths() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-apply-index-'));
  try {
    const index = path.join(scratch, 'index');
    const real = path.resolve(top, git(['rev-parse', '--git-path', 'index']).trim());
    if (fs.existsSync(real)) fs.copyFileSync(real, index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    const before = git(['write-tree'], env).trim();
    git(['apply', '--cached', patch], env);
    const after = git(['write-tree'], env).trim();
    // :<old mode> <new mode> <old sha> <new sha> <status> NUL <path> NUL
    const raw = git(['diff-tree', '-r', '-z', '--no-renames', before, after]).split('\0');
    const out = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [was, now] = raw[i].slice(1).split(' ');
      out.push({ file: raw[i + 1], was, now });
    }
    return out;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

let changed = [];
try {
  changed = changedPaths();
} catch (e) {
  refuse(`the patch does not apply to what git has recorded, nothing was written.\n${said(e)}`);
}
const GONE = '000000';
const SUBMODULE = '160000';
// A submodule is a directory on disk, so taking one away is refused here too, before anything is written.
const notFiles = changed.filter((c) => c.was === SUBMODULE || (c.now !== GONE && !c.now.startsWith('100')));
if (notFiles.length) refuse(`this patch writes a symlink, or adds or removes a submodule, which is not a file to replace by rename. Use \`git apply\`. Nothing was written.\n${notFiles.map((c) => c.file).join('\n')}`);

// Untracked files (`??`) are not a reason to refuse: this tool and its patch are themselves untracked
// until the commit that follows. Nor is a modified tracked file the patch does not touch — a change
// often lands as "new files plus a close-path patch" in one commit, and files nothing loads
// mid-run are edited directly. Only a modified file that the patch TARGETS is refused, because
// then the rename would replace edits git has not recorded.
const targets = new Map(changed.map((c) => [c.file, c]));
const dirtyBefore = git(['status', '--porcelain', '-z', '--no-renames']).split('\0')
  .filter((l) => l && !l.startsWith('??') && targets.has(l.slice(3)));
if (dirtyBefore.length) {
  refuse(`${dirtyBefore.length} file(s) this patch targets carry uncommitted edits. Commit or stash them first, so the rename replaces exactly what git thinks is there.\n${dirtyBefore.join('\n')}`);
}
try {
  git(['apply', '--cached', patch]);
} catch (e) {
  refuse(`the patch could not be staged, nothing was written.\n${said(e)}`);
}
const abs = (f) => path.join(top, f);
const result = replaceFromIndex({
  files: changed.filter((c) => c.now !== GONE).map((c) => c.file),
  readStaged: (f) => execFileSync('git', ['-C', top, 'show', `:${f}`], { encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }),
  // null, not a throw: a path the patch ADDS has no target yet, and that is the normal case. The
  // executable bit is the patch's to set when the patch changes the mode, new file or old.
  statTarget: (f) => {
    const { was, now } = targets.get(f);
    let mode = null;
    try { mode = fs.statSync(abs(f)).mode; } catch { /* not on disk yet */ }
    if (was === now) return mode === null ? null : { mode };
    return { mode: now === '100755' ? (mode ?? DEFAULT_NEW_MODE) | 0o111 : (mode ?? DEFAULT_NEW_MODE) & ~0o111 };
  },
  writeTmp: (tmp, bytes, mode) => {
    fs.mkdirSync(path.dirname(abs(tmp)), { recursive: true });
    fs.writeFileSync(abs(tmp), bytes, { mode });
  },
  rename: (tmp, f) => fs.renameSync(abs(tmp), abs(f)),
  unlink: (tmp) => fs.unlinkSync(abs(tmp)),
});
if (!result.ok) {
  console.error(result.why);
  if (result.replaced.length) {
    console.error('The index is still staged with the whole patch: `git status` shows which files on disk are behind it.');
  } else {
    // Nothing on disk changed, so take the patch back out of the index: left in, a second run read its
    // own staging as somebody's uncommitted edits and refused.
    try {
      git(['apply', '--cached', '-R', patch]);
      console.error('The index is as it was. Fix the cause and run this again.');
    } catch (e) {
      console.error(`The patch is still staged in the index and could not be taken back out: ${said(e)}`);
    }
  }
  process.exit(2);
}
for (const r of result.replaced) console.log(`replaced by rename: ${r.file} (${r.bytes} bytes, mode ${r.mode.toString(8)})`);
// Deletions last: until here every file the old code needs is still on disk.
// On a disk that ignores case, the old name of a `readme.md` -> `README.md` rename still opens the file just
// written. Every written file is a fresh one renamed into place, so the same file id means the same file.
const fileId = (f) => { try { const s = fs.lstatSync(abs(f), { bigint: true }); return s.ino ? `${s.dev}:${s.ino}` : null; } catch { return null; } };
const written = new Set(result.replaced.map((r) => fileId(r.file)));
const gone = changed.filter((c) => c.now === GONE).filter((c) => {
  const id = fileId(c.file);
  return id === null || !written.has(id);
});
for (const c of gone) {
  fs.rmSync(abs(c.file), { force: true });
  console.log(`removed: ${c.file}`);
}
console.log(`${result.replaced.length} file(s) replaced atomically${gone.length ? `, ${gone.length} removed` : ''}; the index is staged, so the next step is a git commit with no add.`);
