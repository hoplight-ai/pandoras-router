#!/usr/bin/env node
// claim-input-test.mjs — text and arguments that corrupted a record or were silently misread.
// A claim and a ledger row are pipe-separated lines, so a `|`, a newline or (in a scope) a space
// inside a value has to survive the trip or be refused. No network.
//
//   node test/claim-input-test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendClaim, readClaims, typed } from '../src/lib/claims.mjs';
import { orphanVerdict, readLanes, recordClose, recordOpen, encodeScope, decodeScope } from '../src/lib/lanes.mjs';
import { withLock } from '../src/lib/lock.mjs';
import { scopesIntersect } from '../src/lib/scope.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

function withWorkspace(fn) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-input-'));
  const lanes = path.join(ws, '_handoffs', '_lanes');
  fs.mkdirSync(lanes, { recursive: true });
  for (const f of ['POLICY.md', 'PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(REPO, 'examples', f), path.join(lanes, f));
  for (const repo of ['web', 'repo-a', 'docs']) fs.mkdirSync(path.join(ws, repo));
  try { return fn(ws); } finally { fs.rmSync(ws, { recursive: true, force: true }); }
}

function brief(ws, name, repo, touches, priority = 5) {
  fs.writeFileSync(path.join(ws, '_handoffs', name), [
    `# ${name}`, '', '## RUN THIS IN', '', `- **Folder:** \`${repo}\``, `- **Touches:** ${touches}`, `- **Priority:** ${priority}`, '',
  ].join('\n'));
}

function cli(ws, ...args) {
  const r = spawnSync(process.execPath, [path.join(REPO, 'src', 'bin', 'router.mjs'), ...args], { cwd: ws, env: { ...process.env, PANDORAS_ROOT: ws }, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const file = (ws, name) => fs.readFileSync(path.join(ws, '_handoffs', '_lanes', name), 'utf8');
const live = (ws) => readClaims(ws).rows.filter((c) => !c.malformed && !c.stale);

/** The first command printed after `label`, split the way a shell splits it, ready to run as is. */
function printedCommand(out, label) {
  const line = out.slice(out.indexOf(label)).split('\n').find((l) => l.includes('pandoras-router '));
  const words = line.slice(line.indexOf('pandoras-router ')).match(/"[^"]*"|\S+/g) ?? [];
  return words.slice(1).map((w) => w.replace(/^"|"$/g, ''));
}

T('RED-PROOF title with a pipe: the claim still holds its repo, so a second lane on a one-writer repo is refused', () => {
  withWorkspace((ws) => {
    brief(ws, 'RepoA-ALPHA1-One.md', 'repo-a', '`src/a.ts`');
    assert.equal(cli(ws, 'open', 'RepoA-ALPHA1-One.md', '--chat', 'Repo A | ALPHA1').status, 0);
    brief(ws, 'RepoA-BETA1-Two.md', 'repo-a', '`src/a.ts`', 1);
    const r = cli(ws, 'open', 'RepoA-BETA1-Two.md', '--chat', 'Repo A BETA1');
    assert.notEqual(r.status, 0, `two lanes are now open on src/a.ts in a repo with one writer; the first claim reads: ${readClaims(ws).rows[0]?.raw}`);
    assert.deepEqual(live(ws).map((c) => [c.repo, c.session]), [['repo-a', 'dispatch-lane-alpha1']]);
  });
});

T('RED-PROOF text with a line break: a title or a reason cannot write a second claim', () => {
  withWorkspace((ws) => {
    const forged = `web | Nobody | ${new Date().toISOString()} | ghost`;
    assert.equal(cli(ws, 'claim', 'take', 'docs', '--as', 'Docs', '--why', `tidy up\n${forged}`).status, 0);
    assert.equal(cli(ws, 'claim', 'take', 'repo-a', '--as', `Repo A\n${forged}`, '--why', 'x').status, 0);
    assert.deepEqual(live(ws).map((c) => c.repo).sort(), ['docs', 'repo-a']);
  });
});

T('RED-PROOF an --id with a pipe in it can be released with the id the tool printed', () => {
  withWorkspace((ws) => {
    const out = cli(ws, 'claim', 'take', 'docs', '--as', 'Docs', '--why', 'x', '--id', 'docs | 1').out;
    assert.equal(cli(ws, ...printedCommand(out, 'Release it')).status, 0);
    assert.deepEqual(live(ws), [], 'released');
  });
});

T('RED-PROOF scope with a space: a second lane declaring the same file is refused after the first one opened', () => {
  withWorkspace((ws) => {
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`docs/Release Notes.md`');
    assert.equal(cli(ws, 'open', 'Web-ALPHA1-One.md', '--chat', 'Web ALPHA1').status, 0);
    brief(ws, 'Web-BETA1-Two.md', 'web', '`docs/Release Notes.md`', 1);
    const r = cli(ws, 'open', 'Web-BETA1-Two.md', '--chat', 'Web BETA1');
    assert.notEqual(r.status, 0, 'both lanes would write docs/Release Notes.md');
    // Wider than the declared path (the whole repo) is a safe reading of it; a path that misses it is not.
    const { scope } = readLanes(ws)[0];
    assert.ok(scope.length && scope.every((p) => scopesIntersect([p], ['docs/Release Notes.md'])), `the ledger records what the lane declared; it reads ${JSON.stringify(scope)}`);
  });
});

T('RED-PROOF scope round trip: every declared path comes back as itself, and "-" is a file and not "writes nothing"', () => {
  for (const scope of [['a b.ts', 'c.ts'], ['a|b.ts'], ['100%.md'], ['a%20b.ts'], ['-'], ['src/a.ts'], ['.'], []]) {
    const field = encodeScope(scope);
    assert.deepEqual(decodeScope(field), scope, `${JSON.stringify(scope)} was written as "${field}"`);
    assert.ok(!field.includes('|'));
  }
  assert.deepEqual(decodeScope('src/a.ts test/50%-off.ts'), ['src/a.ts', 'test/50%-off.ts'], 'a row written before the encoding still reads');
});

T('RED-PROOF ledger text: a pipe or line break in a close reason does not shift the columns after it or add a row', () => {
  withWorkspace((ws) => {
    recordOpen(ws, { lane: 'alpha1', repo: 'web', report: 'r.md', scope: ['a.ts'], session: 's', stamp: new Date().toISOString() });
    recordClose(ws, {
      lane: 'alpha1', status: 'PARTIAL', merged: 'yes', green: 'no', live: 'yes', renamed: 'yes', reportFree: 'yes', stamp: new Date().toISOString(),
      reason: 'build said a | b\nCLOSE | alpha1 | DONE | yes | yes | yes | yes | yes | 2026-09-15T00:00:00Z', ownerWay: 'n/a', inScope: 'no',
    });
    const lane = readLanes(ws)[0];
    assert.equal(lane.status, 'PARTIAL', 'the reason text must not become a CLOSE of its own');
    assert.equal(lane.inScope, 'no', 'in-scope is read from its own column');
  });
});

T('RED-PROOF mistyped or incomplete flags: open refuses and writes nothing rather than opening for real', () => {
  withWorkspace((ws) => {
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    const before = file(ws, 'LANES.md');
    for (const extra of [['--chat', 'A', '--dryrun'], ['--chat', '--queued'], ['--chat', 'Web', 'ALPHA1']]) {
      const r = cli(ws, 'open', 'Web-ALPHA1-One.md', ...extra);
      assert.equal(file(ws, 'LANES.md'), before, `\`open ... ${extra.join(' ')}\` opened a lane`);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /usage/);
    }
  });
});

T('RED-PROOF claim arguments: a flag\'s value is never read as the repo, and an unknown flag is refused', () => {
  withWorkspace((ws) => {
    const r = cli(ws, 'claim', 'take', '--as', 'web', 'repo-a', '--why', 'x');
    assert.deepEqual(live(ws).map((c) => c.repo), ['repo-a'], `the repo named was repo-a: ${r.out.split('\n')[1]}`);
    const before = file(ws, 'CLAIMS.md');
    for (const args of [['take', 'docs', '--as', 'D', '--why', 'x', '--dry-run'], ['take', 'docs', '--as', 'D', '--why', 'x', '--id'], ['take', 'docs', '--as', 'Docs', 'Tidy', '--why', 'x']]) {
      assert.notEqual(cli(ws, 'claim', ...args).status, 0, `claim ${args.join(' ')}`);
      assert.equal(file(ws, 'CLAIMS.md'), before, 'nothing written');
    }
  });
});

T('RED-PROOF a policy or prefix file that refuses to load: open and claim print its message, not a stack trace', () => {
  withWorkspace((ws) => {
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    const lanes = path.join(ws, '_handoffs', '_lanes');
    const open = ['open', 'Web-ALPHA1-One.md', '--chat', 'Web ALPHA1'];
    const take = ['claim', 'take', 'web', '--as', 'Web', '--why', 'x'];
    const refused = (args, says) => {
      const r = cli(ws, ...args);
      assert.notEqual(r.status, 0);
      assert.doesNotMatch(r.out, /\n\s+at /, `${args[0]} printed a stack trace`);
      assert.match(r.out, /REFUSED/);
      assert.match(r.out, says);
    };
    const policy = path.join(lanes, 'POLICY.md');
    const text = fs.readFileSync(policy, 'utf8');
    fs.writeFileSync(policy, text.replace('| 5173 | push |', '| 5173 | sideways |'));
    for (const args of [take, open]) refused(args, /deploy "sideways"/);
    fs.writeFileSync(policy, text);
    fs.rmSync(path.join(lanes, 'PREFIXES.md'));
    refused(open, /PREFIXES\.md/);
    assert.deepEqual(live(ws), []);
  });
});

T('RED-PROOF started through a linked directory, open still runs: it does not print nothing and exit 0', () => {
  withWorkspace((ws) => {
    const linked = path.join(ws, 'linked');
    // A junction needs no privilege on Windows, and the type is ignored everywhere else.
    fs.symlinkSync(path.join(REPO, 'src'), linked, 'junction');
    const r = spawnSync(process.execPath, [path.join(linked, 'bin', 'lane-open.mjs')], { cwd: ws, env: { ...process.env, PANDORAS_ROOT: ws }, encoding: 'utf8' });
    assert.match(r.stderr, /usage: pandoras-router open/, `exit ${r.status} and no output`);
    assert.equal(r.status, 2);
  });
});

T('RED-PROOF open\'s last line: running the close command it prints closes the lane, also when the lane id has a space', () => {
  for (const name of ['Docs-NOTE1-Tidy.md', 'Docs Tidy.md']) {
    withWorkspace((ws) => {
      brief(ws, name, 'docs', '`a.md`');
      const opened = cli(ws, 'open', name, '--chat', 'Docs');
      assert.equal(opened.status, 0, opened.out);
      const cmd = printedCommand(opened.out, 'Close it with:');
      const r = cli(ws, ...cmd);
      assert.notEqual(readLanes(ws)[0].status, 'OPEN', `\`${cmd.join(' ')}\` left the lane open: ${r.out.trim().split('\n').pop()}`);
      assert.deepEqual(live(ws), [], 'and its claim released');
    });
  }
});

T('RED-PROOF board: running the command it prints beside an orphaned lane closes that lane', () => {
  // Two separate places build the command: a lane with no claim, and one past the active window.
  for (const hoursAgo of [1, 13]) {
    withWorkspace((ws) => {
      const stamp = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
      recordOpen(ws, { lane: 'note1', repo: 'docs', report: 'done-note1.md', scope: ['a.md'], session: 's', stamp });
      const cmd = printedCommand(cli(ws, 'board').out, 'close it:');
      cli(ws, ...cmd);
      assert.notEqual(readLanes(ws)[0].status, 'OPEN', `\`${cmd.join(' ')}\` left the lane orphaned`);
    });
  }
});

T('RED-PROOF claim take: the release command it prints works as typed when the id has a space in it', () => {
  withWorkspace((ws) => {
    const out = cli(ws, 'claim', 'take', 'docs', '--as', 'Docs', '--why', 'x', '--id', 'docs one').out;
    const r = cli(ws, ...printedCommand(out, 'Release it'));
    assert.deepEqual(live(ws), [], `not released: ${r.out.trim()}`);
    assert.doesNotMatch(file(ws, 'CLAIMS.md'), /# Release it with/, 'and the instruction above it is retired');
  });
});

T('CRLF records and a missing final newline: lines still read, still release, and an append starts its own line', () => {
  withWorkspace((ws) => {
    const at = path.join(ws, '_handoffs', '_lanes', 'CLAIMS.md');
    fs.writeFileSync(at, `# CLAIMS\r\nrepo-a | A | ${new Date().toISOString()} | one`);
    assert.equal(cli(ws, 'claim', 'take', 'docs', '--as', 'D', '--why', 'x', '--id', 'two').status, 0);
    assert.deepEqual(live(ws).map((c) => c.session), ['one', 'two']);
    assert.equal(cli(ws, 'claim', 'release', '--id', 'one').status, 0);
    assert.deepEqual(live(ws).map((c) => c.session), ['two']);
  });
});

T('RED-PROOF old scope rows: only what the encoding writes is decoded, so a file whose own name has %2F or %41 in it reads as itself', () => {
  for (const p of ['src/a%2Fb.ts', 'src/%41.ts', 'src/%E2%82%AC.md', 'src/x%2D1.ts', 'src/%2e%2e/a.ts']) {
    assert.deepEqual(decodeScope(p), [p], `a row written as ${p}`);
  }
  // And every character the encoding does write still comes back.
  for (let c = 0; c <= 0xffff; c++) {
    const ch = String.fromCharCode(c);
    if (!/[\s|%]/.test(ch)) continue;
    assert.deepEqual(decodeScope(encodeScope([`a${ch}b.ts`])), [`a${ch}b.ts`], `U+${c.toString(16)}`);
  }
});

T('RED-PROOF an --id a shell would act on inside quotes is refused, because the release command is printed to be pasted', () => {
  withWorkspace((ws) => {
    const before = file(ws, 'CLAIMS.md');
    for (const id of ['ops `id`', 'ops $(id)', 'ops $HOME', 'ops " x', 'ops \\', 'ops !!', 'ops %PATH%']) {
      const r = cli(ws, 'claim', 'take', 'docs', '--as', 'Docs', '--why', 'x', '--id', id);
      assert.equal(file(ws, 'CLAIMS.md'), before, `${id} was written, and the command to release it was printed as: ${r.out.split('\n').find((l) => l.includes('claim release --id'))?.trim()}`);
      assert.notEqual(r.status, 0, id);
      assert.match(r.out, /REFUSED[\s\S]*--id/, id);
      assert.doesNotMatch(r.out, /pandoras-router claim release/, id);
    }
    // One that is already in the file, from before or by hand, can still be let go.
    withLock(ws, () => appendClaim(ws, { repo: 'docs', chat: 'Docs', stamp: new Date().toISOString(), session: 'ops $HOME' }));
    assert.equal(cli(ws, 'claim', 'release', '--id', 'ops $HOME').status, 0);
    assert.deepEqual(live(ws), []);
  });
});

T('RED-PROOF a lane id from a filename a shell would act on: open refuses it, and no command is printed around one', () => {
  withWorkspace((ws) => {
    const name = 'Web-$(id) x-Two.md';
    brief(ws, name, 'web', '`src/a.ts`');
    const before = file(ws, 'LANES.md');
    const r = cli(ws, 'open', name, '--chat', 'A');
    assert.equal(file(ws, 'LANES.md'), before, `the lane was opened, and its close command was printed as: ${r.out.split('\n').find((l) => l.includes('pandoras-router close'))?.trim()}`);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /REFUSED[\s\S]*[Rr]ename/);
    // A row that is already in the ledger.
    const v = orphanVerdict({ lane: 'web-$(id) x', repo: 'web', status: 'OPEN', worktree: 'w', opened: new Date().toISOString() }, { worktreeExists: false });
    assert.doesNotMatch(v.closeCmd, /\$\(/, v.closeCmd);
  });
  for (const id of ['a`id`', 'a$(id)', 'a"b', 'a\\', 'a!!', 'a%PATH%', 'a\nid']) assert.match(typed(id), /^[\w-]+$/, `${JSON.stringify(id)} is printed as ${typed(id)}`);
  assert.equal(typed('ops 1'), '"ops 1"');
  assert.equal(typed('50% off'), '"50% off"', 'one percent sign expands to nothing');
});

T('RED-PROOF a direct claim refused over a dead lane says where dead lanes are listed, and the board does list it', () => {
  withWorkspace((ws) => {
    const git = (...a) => execFileSync('git', ['-C', path.join(ws, 'web'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    assert.equal(cli(ws, 'open', 'Web-ALPHA1-One.md', '--chat', 'Web ALPHA1').status, 0);
    fs.rmSync(path.join(ws, 'web-alpha1'), { recursive: true, force: true });
    const r = cli(ws, 'claim', 'take', 'web', '--as', 'B', '--why', 'x');
    assert.notEqual(r.status, 0, 'premise: the dead lane still holds its claim');
    assert.match(r.out, /pandoras-router board/, 'the refusal names the command that tells a dead lane from a live one');
    assert.match(cli(ws, 'board').out, /alpha1[\s\S]*ORPHANED[\s\S]*pandoras-router close alpha1 --apply/);
  });
});

T('RED-PROOF paths printed by open work from the directory it was run in, not only from the workspace root', () => {
  withWorkspace((outer) => {
    const ws = path.join(outer, 'work space');
    fs.mkdirSync(path.join(ws, 'web'), { recursive: true });
    fs.renameSync(path.join(outer, '_handoffs'), path.join(ws, '_handoffs'));
    const git = (...a) => execFileSync('git', ['-C', path.join(ws, 'web'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(ws, 'web', 'package.json'), '{}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    brief(ws, 'Web-ALPHA1-One.md', 'web', '`src/a.ts`');
    const cwd = fs.realpathSync(path.join(outer, 'docs'));
    const open = (...extra) => spawnSync(process.execPath, [path.join(REPO, 'src', 'bin', 'router.mjs'), 'open', 'Web-ALPHA1-One.md', '--chat', 'A', ...extra], { cwd, env: { ...process.env, PANDORAS_ROOT: ws }, encoding: 'utf8' }).stdout;
    const same = (printed, want, what) => assert.equal(
      fs.existsSync(path.resolve(cwd, printed)) && fs.realpathSync(path.resolve(cwd, printed)), fs.realpathSync(want), `${what}: "${printed}" from ${path.basename(cwd)}`);
    const dry = /git -C ("[^"]*"|\S+) /.exec(open('--dry-run'));
    same(dry[1].replace(/"/g, ''), path.join(ws, 'web'), 'the repo in the dry run');
    const out = open();
    same(/npm --prefix ("[^"]*"|\S+) ci/.exec(out)[1].replace(/"/g, ''), path.join(ws, 'web-alpha1'), 'npm --prefix');
    same(/^ {2}checkout +(.+?) {3}\(/m.exec(out)[1], path.join(ws, 'web-alpha1'), 'the checkout line');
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
console.log(`CLAIM INPUT ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${tests.filter((t) => t.name.startsWith('RED-PROOF')).length} of them are RED-PROOF: each was watched failing before its fix.`);
if (fails.length) throw new Error(`claim-input-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
