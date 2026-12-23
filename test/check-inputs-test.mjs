// check-inputs-test.mjs: `check` on a workspace that is broken in ways it used to call OK.
//
// WHY. The README says `check` "exits non-zero the moment there's anything to fix, so `check && alloc`
// is a safe chain", and check.mjs says every failure becomes a problem line rather than a stack trace.
// Each case below is a workspace where a later command cannot do its job (a probe that can never be
// sent, a claim that holds no repo, a ledger line every reader drops) or where `check` itself fell
// over or said nothing. The last cases are the front door given a word that is not a subcommand.
//
// Every fixture lives under os.tmpdir() and is removed at the end of its test.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkWorkspace } from '../src/lib/check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..');
const EXAMPLES = path.join(REPO, 'examples');
const BIN = path.join(REPO, 'src', 'bin');

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- fixtures

/** A temp directory holding a workspace copied from examples/, handed to `fn` and removed afterwards. */
function withWorkspace(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-check-in-'));
  try {
    const lanes = path.join(root, '_handoffs', '_lanes');
    fs.mkdirSync(lanes, { recursive: true });
    for (const f of ['POLICY.md', 'PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(EXAMPLES, f), path.join(lanes, f));
    const edit = (name, from, to) => {
      const file = path.join(lanes, name);
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.includes(from), `premise: examples/${name} still carries ${from}`);
      fs.writeFileSync(file, text.replace(from, () => to));
    };
    const add = (name, line) => fs.appendFileSync(path.join(lanes, name), `${line}\n`);
    return fn({ root, lanes, edit, add });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const run = (script, args, root) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, PANDORAS_ROOT: root } });
const said = (problems) => problems.map((p) => `${p.file}: ${p.message}`).join('\n') || '(no problems)';

// ---------------------------------------------------------------- check itself must not fall over

for (const name of ['CLAIMS.md', 'LANES.md']) {
  T(`RED-PROOF a ${name} that cannot be read is a problem line naming it, not a stack trace, and the other files are still checked`, () => {
    withWorkspace(({ root, lanes, add }) => {
      // A directory where the file should be: unreadable on every OS, and as root, unlike a mode bit.
      fs.rmSync(path.join(lanes, name));
      fs.mkdirSync(path.join(lanes, name));
      if (name === 'CLAIMS.md') add('LANES.md', 'OPEN | short1 | web');
      else add('CLAIMS.md', 'web | broken');
      const r = run(path.join(BIN, 'check.mjs'), [], root);
      assert.notEqual(r.status, 0);
      assert.doesNotMatch(r.stderr, /\n\s+at /, `check crashed: ${r.stderr.split('\n').find((l) => /Error/.test(l))}`);
      assert.match(r.stdout, new RegExp(`${name.replace('.', '\\.')}\\n\\s+\\[error\\]`), r.stdout);
      assert.match(r.stdout, name === 'CLAIMS.md' ? /OPEN record needs/ : /does not parse as a claim/, 'the file after the broken one was not checked');
    });
  });
}

T('RED-PROOF check started through a linked directory still checks: it used to print nothing and exit 0', () => {
  withWorkspace(({ root, add }) => {
    add('CLAIMS.md', 'web | broken');
    // A copy of src/, so nothing that cleans up the link can ever reach the real one. A junction
    // needs no privilege on Windows; elsewhere the type argument is ignored.
    const copy = path.join(root, 'copy');
    fs.cpSync(path.join(REPO, 'src'), copy, { recursive: true });
    const link = path.join(root, 'tool');
    fs.symlinkSync(copy, link, 'junction');
    const r = run(path.join(link, 'bin', 'check.mjs'), [], root);
    assert.match(r.stdout, /does not parse as a claim/, `check printed ${JSON.stringify(r.stdout)} and exited ${r.status}`);
    assert.notEqual(r.status, 0);
  });
});

// ---------------------------------------------------------------- rows that load and can never work

T('RED-PROOF a liveness row whose credential the probe will always refuse to read is named', () => {
  withWorkspace(({ root, edit }) => {
    edit('POLICY.md', 'basic:PANDORAS_REPO_A_PROBE_AUTH', 'basic:REPO_A_PROBE_AUTH');
    const { problems } = checkWorkspace(root);
    assert.ok(problems.some((p) => /repo-a/.test(p.message) && /REPO_A_PROBE_AUTH/.test(p.message) && /PANDORAS_/.test(p.message)), said(problems));
  });
});

T('RED-PROOF a credential nothing will read is not an error: the verify form decides whether the probe runs', () => {
  for (const [verify, named] of /** @type {[string, boolean][]} */ ([['script:prove', false], ['none', false], ['string', true], ['sha:/v:c', true], ['header:/v:x-release', true]])) {
    withWorkspace(({ root, edit }) => {
      edit('POLICY.md', '| cli | `string` |', `| cli | \`${verify}\` |`);
      edit('POLICY.md', 'basic:PANDORAS_REPO_A_PROBE_AUTH', 'basic:REPO_A_PROBE_AUTH');
      const { problems } = checkWorkspace(root);
      assert.equal(problems.some((p) => /REPO_A_PROBE_AUTH/.test(p.message)), named, `verify ${verify}: ${said(problems)}`);
    });
  }
});

T('RED-PROOF a repo proved by a sha or header echo with no url to ask is named', () => {
  for (const verify of ['sha:/api/status:release', 'header:/api/status:x-release']) {
    withWorkspace(({ root, edit }) => {
      edit('POLICY.md', '| push | `sha:/api/status:release` | https://web.example.com |', `| push | \`${verify}\` | - |`);
      const { problems } = checkWorkspace(root);
      assert.ok(problems.some((p) => /"web"/.test(p.message) && /no url/.test(p.message)), said(problems));
    });
  }
});

T('RED-PROOF a claim on a repo the policy does not know is named, because it holds nothing', () => {
  withWorkspace(({ root, add }) => {
    const now = new Date().toISOString();
    add('CLAIMS.md', `wbe | Hand edit | ${now} | direct-hand-1`);
    add('CLAIMS.md', `* | Hygiene pass | ${now} | sweep:tidy`);
    add('CLAIMS.md', `web | Real one | ${now} | direct-hand-2`);
    const { problems } = checkWorkspace(root);
    assert.equal(problems.length, 1, said(problems));
    assert.match(problems[0].message, /"wbe"/);
    assert.match(problems[0].file, /CLAIMS\.md$/);
  });
});

T('RED-PROOF a REVERT record too short for the ledger reader is named, like every other record kind', () => {
  withWorkspace(({ root, add }) => {
    add('LANES.md', 'REVERT | cap1 | web | 1111111');
    const { problems } = checkWorkspace(root);
    assert.ok(problems.some((p) => /REVERT record needs at least 7 fields/.test(p.message)), said(problems));
  });
});

// ---------------------------------------------------------------- the front door

T('RED-PROOF the front door answers a word it does not know with the usage line, including a word every object has', () => {
  withWorkspace(({ root }) => {
    for (const word of ['nope', 'constructor', 'toString', '__proto__']) {
      const r = run(path.join(BIN, 'router.mjs'), [word], root);
      assert.match(r.stderr, /^usage: pandoras-router/, `"${word}" crashed the front door: ${r.stderr.split('\n').find((l) => /Error/.test(l))}`);
      assert.equal(r.status, 2, `"${word}" exited ${r.status}`);
    }
  });
});

T('premise: the workspace every case above starts from is one check calls OK', () => {
  withWorkspace(({ root }) => {
    const r = run(path.join(BIN, 'router.mjs'), ['check'], root);
    assert.equal(r.status, 0, r.stdout);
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
console.log(`CHECK INPUTS ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${tests.filter((t) => t.name.startsWith('RED-PROOF')).length} of them are RED-PROOF: each is a broken workspace or command that used to read as fine, or crash.`);
if (fails.length) {
  throw new Error(`check-inputs-test.mjs: ${fails.length}/${tests.length} assertion(s) failed — see FAIL lines above.`);
}
