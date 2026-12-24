// scope-lanes-test.mjs — two lanes on one file, with every path spelled perfectly.
//
// The other scope suites hold the reader. These are the cases where both declarations were read
// exactly right and the allocator still said FIRE NOW twice: it looked one lane's scope up under
// another lane's name, it never compared a workspace-root lane with the repo that lane was writing
// into, or it did not know two paths were one file on disk. Plus the bad input that made `alloc`
// answer a different question from the one asked, or not answer at all.
//
// Everything here drives `gather()` (the read `alloc` and `open` share) or the real command line,
// over a real workspace. It throws on failure rather than calling process.exit(), so the runner that
// imports several of these files cannot mask a red with its own later exit call.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gather } from '../src/bin/lane-alloc.mjs';
import { recordOpen, recordClose } from '../src/lib/lanes.mjs';
import { appendClaim } from '../src/lib/claims.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES = path.join(HERE, '..', 'examples');
const ROUTER = path.join(HERE, '..', 'src', 'bin', 'router.mjs');

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

/** A workspace with `web`, `api` and the root itself as targets, nine writers each. */
function withWorkspace(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-lanes-'));
  try {
    const lanes = path.join(root, '_handoffs', '_lanes');
    fs.mkdirSync(lanes, { recursive: true });
    for (const f of ['PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(EXAMPLES, f), path.join(lanes, f));
    const row = (repo) => `| ${repo} | 1 | 9 | ${repo}-seat | - | none | none | - |`;
    fs.writeFileSync(path.join(lanes, 'POLICY.md'), [
      '<!-- table: repos -->', '',
      '| repo | tier | writers | dispatch | port | deploy | verify | url |',
      '|---|---|---|---|---|---|---|---|', row('web'), row('api'), row('root'), '',
    ].join('\n'));
    fs.mkdirSync(path.join(root, 'web'));
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const brief = (root, name, repo, touches) =>
  fs.writeFileSync(path.join(root, '_handoffs', name), `# x\n\n## RUN THIS IN\n\n- **Folder:** \`${repo}\`\n${touches === null ? '' : `- **Touches:** ${touches}\n`}`);

/** What `open` writes for a card: the claim line and the OPEN row. */
function opened(root, card) {
  const stamp = new Date().toISOString();
  appendClaim(root, { repo: card.repo, chat: `chat ${card.lane}`, stamp, session: card.session });
  recordOpen(root, { lane: card.lane, repo: card.repo, report: card.report, scope: card.scope, session: card.session, stamp });
}

const cardFor = (root, name) => {
  const c = gather({ root, limit: 99 }).cards.find((x) => x.brief === name);
  assert.ok(c, `fixture: ${name} is carded`);
  return c;
};
const firing = (root) => gather({ root, limit: 99 }).cards.filter((c) => !c.firesAfter).map((c) => c.brief);

// ---------------------------------------------------------------- one lane id, two lanes
T('RED-PROOF lanes: a lane id used in two repos cannot lend one repo the other repo\'s scope', () => withWorkspace((root) => {
  // `Web-FIX1` and `Api-FIX1` are both lane `fix1`, with one session id between them. The scope of an
  // open lane was looked up by session alone, so web's claim read as holding what api's lane declared.
  brief(root, 'Web-FIX1-One.md', 'web', '`src/pool.ts`');
  const web = cardFor(root, 'Web-FIX1-One.md');
  opened(root, web);
  opened(root, { ...web, repo: 'api', scope: ['docs'] });
  brief(root, 'Web-NEXT2-Same-File.md', 'web', '`src/pool.ts`\n- **Priority:** 1');
  assert.ok(cardFor(root, 'Web-NEXT2-Same-File.md').firesAfter, 'a second lane fires on src/pool.ts while the first is open on it');
}));

T('RED-PROOF lanes: two briefs that derive one lane id never both fire, in one repo or across two', () => {
  // One id is one worktree, one branch prefix, one session and one ledger record. Whichever opened
  // second replaced the first one's OPEN row, and closing either released both claims.
  for (const other of ['web', 'api']) withWorkspace((root) => {
    brief(root, 'Web-FIX1-One.md', 'web', '`src/a.ts`');
    brief(root, 'More-FIX1-Two.md', other, '`src/b.ts`');
    const now = firing(root);
    assert.equal(now.length, 1, `both lane fix1 briefs say FIRE NOW (web and ${other}): ${now.join(', ')}`);
    const first = cardFor(root, now[0]);
    opened(root, first);
    assert.deepEqual(firing(root), [], 'with fix1 open, neither brief may open a second fix1');
  });
});

T('RED-PROOF lanes: an open `Touches: none` lane is not offered again while it runs', () => withWorkspace((root) => {
  brief(root, 'Web-READ1-Audit.md', 'web', 'none');
  assert.deepEqual(firing(root), ['Web-READ1-Audit.md']);
  opened(root, cardFor(root, 'Web-READ1-Audit.md'));
  assert.deepEqual(firing(root), [], 'the same brief says FIRE NOW again, so two sessions do one lane\'s work');
}));

T('lanes: once a lane has closed, its id no longer holds another repo\'s brief', () => withWorkspace((root) => {
  brief(root, 'Web-ONE1-A.md', 'web', '`src/a.ts`');
  const c = cardFor(root, 'Web-ONE1-A.md');
  recordOpen(root, { lane: c.lane, repo: c.repo, report: c.report, scope: c.scope, session: c.session, stamp: new Date().toISOString() });
  recordClose(root, { lane: c.lane, status: 'DONE', merged: 'yes', green: 'yes', live: 'yes', renamed: 'yes', reportFree: 'yes', stamp: new Date().toISOString() });
  brief(root, 'Web-TWO2-B.md', 'web', '`src/a.ts`');
  assert.equal(cardFor(root, 'Web-TWO2-B.md').firesAfter, null);
}));

// ---------------------------------------------------------------- every live holder is in the reason
// `--queued` overrides the reason the dispatcher was shown, so a live overlap missing from that reason
// is one nobody decided to override.
const reasonFor = (root, name) => cardFor(root, name).firesAfter ?? '(none: it fires now)';

T('RED-PROOF holders: a Not-Before date does not hide a claim that is live on the same file', () => withWorkspace((root) => {
  brief(root, 'Web-BETA1-Holder.md', 'web', '`src/a.ts`');
  opened(root, cardFor(root, 'Web-BETA1-Holder.md'));
  brief(root, 'Web-LATER1-Dated.md', 'web', '`src/a.ts`\n- **Not-Before:** 2999-01-01');
  brief(root, 'Web-LATER2-Elsewhere.md', 'web', '`src/z.ts`\n- **Not-Before:** 2999-01-01');
  assert.match(reasonFor(root, 'Web-LATER1-Dated.md'), /^Not-Before 2999-01-01/);
  assert.match(reasonFor(root, 'Web-LATER1-Dated.md'), /active claim "chat beta1" — scopes overlap at src\/a\.ts/, `the reason never names the holder: ${reasonFor(root, 'Web-LATER1-Dated.md')}`);
  assert.doesNotMatch(reasonFor(root, 'Web-LATER2-Elsewhere.md'), /beta1/, 'a claim that overlaps nothing is not a reason');
}));

T('RED-PROOF holders: two live claims on this lane\'s files are both named', () => withWorkspace((root) => {
  for (const [name, file] of [['Web-HOLD1-A.md', 'src/a.ts'], ['Web-HOLD2-B.md', 'src/b.ts']]) {
    brief(root, name, 'web', `\`${file}\``);
    opened(root, cardFor(root, name));
  }
  brief(root, 'Web-WIDE3-Both.md', 'web', '`src`');
  for (const holder of ['hold1', 'hold2']) assert.match(reasonFor(root, 'Web-WIDE3-Both.md'), new RegExp(`"chat ${holder}"`), `${holder} is live on this scope and missing from: ${reasonFor(root, 'Web-WIDE3-Both.md')}`);
}));

T('RED-PROOF holders: a full repo does not hide which claim is on the same file', () => withWorkspace((root) => {
  const file = path.join(root, '_handoffs', '_lanes', 'POLICY.md');
  for (const [name, touches] of [['Web-HOLD1-A.md', 'src/a.ts'], ['Web-HOLD2-B.md', 'src/b.ts']]) {
    brief(root, name, 'web', `\`${touches}\``);
    opened(root, cardFor(root, name));
  }
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('| web | 1 | 9 |', '| web | 1 | 2 |'));
  brief(root, 'Web-NEXT3-Same.md', 'web', '`src/b.ts`');
  assert.match(reasonFor(root, 'Web-NEXT3-Same.md'), /repo capacity 2/);
  assert.match(reasonFor(root, 'Web-NEXT3-Same.md'), /"chat hold2" — scopes overlap at src\/b\.ts/, `the cap named one claim and hid the one on this file: ${reasonFor(root, 'Web-NEXT3-Same.md')}`);
}));

T('RED-PROOF holders: a date does not hide a root lane on the same file, or the same lane id open in another repo', () => withWorkspace((root) => {
  brief(root, 'Root-DESK1-Sweep.md', 'root', '`web/src/a.ts`');
  opened(root, cardFor(root, 'Root-DESK1-Sweep.md'));
  brief(root, 'Api-FIX1-One.md', 'api', '`src/x.ts`');
  opened(root, cardFor(root, 'Api-FIX1-One.md'));
  brief(root, 'Web-FIX1-Two.md', 'web', '`src/a.ts`\n- **Not-Before:** 2999-01-01');
  assert.match(reasonFor(root, 'Web-FIX1-Two.md'), /"chat desk1" on root/, `the root lane is missing from: ${reasonFor(root, 'Web-FIX1-Two.md')}`);
  assert.match(reasonFor(root, 'Web-FIX1-Two.md'), /lane fix1 is already open on api/);
}));

T('RED-PROOF holders: reopening a closed lane over a live one says so, in the refusal and in the override note', () => withWorkspace((root) => {
  // No race anywhere: alpha1 opens and closes short of DONE, beta1 opens on the file it left, and
  // `open alpha1 --queued` then put two live claims on it with only CLOSED-UNRENAMED ever mentioned.
  const router = (...args) => spawnSync(process.execPath, [ROUTER, ...args], { env: { ...process.env, PANDORAS_ROOT: root }, encoding: 'utf8' });
  const git = (...args) => assert.equal(spawnSync('git', ['-C', path.join(root, 'web'), ...args], { encoding: 'utf8' }).status, 0, `git ${args[0]}`);
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
  git('branch', '-M', 'main');
  brief(root, 'Web-ALPHA1-First.md', 'web', '`src/a.ts`');
  assert.equal(router('open', 'Web-ALPHA1-First.md', '--chat', 'Web ALPHA1').status, 0);
  router('close', 'alpha1', '--apply');
  brief(root, 'Web-BETA1-Second.md', 'web', '`src/a.ts`\n- **Priority:** 1');
  const beta = router('open', 'Web-BETA1-Second.md', '--chat', 'Web BETA1');
  assert.equal(beta.status, 0, beta.stderr);

  const refused = router('open', 'Web-ALPHA1-First.md', '--chat', 'Web ALPHA1');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /CLOSED-UNRENAMED/);
  assert.match(refused.stderr, /"Web BETA1"/, 'the refusal never names Web BETA1, which is live on src/a.ts');

  const forced = router('open', 'Web-ALPHA1-First.md', '--chat', 'Web ALPHA1', '--queued');
  assert.equal(forced.status, 0, `--queued is still a deliberate override: ${forced.stderr}`);
  const note = fs.readFileSync(path.join(root, '_handoffs', '_lanes', 'LANES.md'), 'utf8').split('\n').find((l) => /OVERRIDE --queued/.test(l)) ?? '';
  assert.match(note, /CLOSED-UNRENAMED/);
  assert.match(note, /Web BETA1/, 'the ledger records what was overridden');
}));

// ---------------------------------------------------------------- the root and the repos inside it
T('RED-PROOF lanes: a workspace-root lane and a repo lane serialize on the file both would write', () => {
  const pairs = [['`web/src/a.ts`', '`src/a.ts`'], ['`web`', '`src/a.ts`'], ['`web/src`', null], ['`web/package.json`', '`package.json`']];
  for (const [rootTouches, webTouches] of pairs) withWorkspace((root) => {
    brief(root, 'Root-DESK1-Sweep.md', 'root', rootTouches);
    brief(root, 'Web-PAGE2-Edit.md', 'web', webTouches);
    const now = firing(root);
    assert.equal(now.length, 1, `root ${rootTouches} and web ${webTouches}: both fire`);
    // and whichever opened first still holds the file, read back from the ledger
    for (const [first, second] of [['Root-DESK1-Sweep.md', 'Web-PAGE2-Edit.md'], ['Web-PAGE2-Edit.md', 'Root-DESK1-Sweep.md']]) {
      const lanesDir = path.join(root, '_handoffs', '_lanes');
      for (const f of ['CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(EXAMPLES, f), path.join(lanesDir, f));
      opened(root, cardFor(root, first));
      assert.ok(cardFor(root, second).firesAfter, `${second} fires while ${first} is open on the same file`);
    }
  });
});

T('RED-PROOF lanes: a root lane whose declared scope widened holds the repos it may write in', () => {
  const pairs = [['`web/docs/My Notes.md`', '`docs`'], ['`*/package.json`', '`package.json`'], ['`**/*.md`', '`README.md`'], ['`.`', '`src/a.ts`'], ['`web/src/a.ts', '`src/a.ts`']];
  for (const [rootTouches, webTouches] of pairs) withWorkspace((root) => {
    brief(root, 'Root-DESK1-Sweep.md', 'root', rootTouches);
    brief(root, 'Web-PAGE2-Edit.md', 'web', webTouches);
    assert.equal(firing(root).length, 1, `root ${rootTouches} and web ${webTouches}: both fire`);
    opened(root, cardFor(root, 'Root-DESK1-Sweep.md')); // and still does once it is only a ledger row
    assert.ok(cardFor(root, 'Web-PAGE2-Edit.md').firesAfter, `web ${webTouches} fires while root ${rootTouches} is open`);
  });
});

T('RED-PROOF lanes: a root lane in a repo\'s folder of its own name meets the lane that wrote it the short way', () => {
  // `web/core.py` in repo `web` reads as `core.py`. If it meant the folder, the root calls it web/web/core.py.
  for (const [rootTouches, webTouches] of [['`web/web/core.py`', '`web/core.py`'], ['`web/web`', '`web/core.py`'], ['`web/web/web/x.py`', '`web/x.py`']]) withWorkspace((root) => {
    brief(root, 'Root-DESK1-Sweep.md', 'root', rootTouches);
    brief(root, 'Web-PAGE2-Edit.md', 'web', webTouches);
    assert.equal(firing(root).length, 1, `root ${rootTouches} and web ${webTouches}: both fire`);
    for (const [first, second] of [['Root-DESK1-Sweep.md', 'Web-PAGE2-Edit.md'], ['Web-PAGE2-Edit.md', 'Root-DESK1-Sweep.md']]) {
      const lanesDir = path.join(root, '_handoffs', '_lanes');
      for (const f of ['CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(EXAMPLES, f), path.join(lanesDir, f));
      opened(root, cardFor(root, first));
      assert.ok(cardFor(root, second).firesAfter, `${second} fires while ${first} is open on the same file`);
    }
  });
});

T('lanes: a root lane with no Touches line holds the root\'s own files and no repo', () => withWorkspace((root) => {
  brief(root, 'Root-DESK1-Sweep.md', 'root', null);
  brief(root, 'Web-PAGE2-Edit.md', 'web', '`src/a.ts`');
  assert.equal(firing(root).length, 2);
}));

T('RED-PROOF lanes: two lane ids that give one checkout name never both fire', () => withWorkspace((root) => {
  brief(root, 'fix login.md', 'web', '`src/a.ts`');
  brief(root, 'fix~login.md', 'web', '`src/b.ts`');
  const cards = gather({ root, limit: 99 }).cards;
  assert.notEqual(cards[0].lane, cards[1].lane, 'fixture: the ids differ');
  assert.equal(cards[0].checkout, cards[1].checkout, 'fixture: the checkout does not');
  assert.equal(firing(root).length, 1, `both would open ${cards[0].checkout}`);
}));

T('RED-PROOF alloc: the card says why a declared scope reads as the whole repo', () => withWorkspace((root) => {
  brief(root, 'Web-PAGE2-Edit.md', 'web', '`docs/My Notes.md`');
  const line = alloc(root).stdout.split('\n').find((l) => /│ {2}scope/.test(l));
  assert.match(line, /could not be read as one path/, line);
}));

T('lanes: a root lane on the workspace\'s own files runs beside every repo', () => withWorkspace((root) => {
  brief(root, 'Root-DESK1-Notes.md', 'root', '`notes/x.md`');
  brief(root, 'Web-PAGE2-Edit.md', 'web', '`src/a.ts`');
  brief(root, 'Api-PAGE3-Edit.md', 'api', '`src/a.ts`');
  assert.equal(firing(root).length, 3);
}));

// ---------------------------------------------------------------- one file, two paths on disk
T('RED-PROOF lanes: a path through a linked directory is the file it points at', () => withWorkspace((root) => {
  const web = path.join(root, 'web');
  fs.mkdirSync(path.join(web, 'lib'));
  fs.mkdirSync(path.join(web, 'app'));
  // `junction` is what Windows allows without extra rights; every other platform ignores the word.
  fs.symlinkSync(path.join(web, 'lib'), path.join(web, 'app', 'shared'), 'junction');
  brief(root, 'Web-LINK1-Through.md', 'web', '`app/shared/x.ts`');
  brief(root, 'Web-LINK2-Direct.md', 'web', '`lib/x.ts`');
  assert.equal(firing(root).length, 1, 'app/shared/x.ts is lib/x.ts on disk and both lanes fire');
  assert.ok(cardFor(root, 'Web-LINK1-Through.md').scope.includes('app/shared/x.ts'), 'the declared path is still on the card');
}));

// ---------------------------------------------------------------- bad input to alloc
const alloc = (root, ...args) =>
  spawnSync(process.execPath, [ROUTER, 'alloc', ...args], { env: { ...process.env, PANDORAS_ROOT: root }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

T('RED-PROOF alloc: a --limit that is not a positive whole number is refused, not read as some other limit', () => withWorkspace((root) => {
  brief(root, 'Web-PAGE2-Edit.md', 'web', '`src/a.ts`');
  for (const bad of ['four', '0', '-1', '2.5']) {
    const r = alloc(root, '--limit', bad);
    assert.equal(r.status, 2, `--limit ${bad} exited ${r.status}`);
    assert.match(r.stderr, /--limit/);
  }
  assert.equal(alloc(root, '--limit', '4').status, 0);
}));

T('RED-PROOF alloc: --limit, --as and --seat with no value are refused, never answered for somebody else', () => withWorkspace((root) => {
  // `--seat --json` took `--json` for the seat and called every brief on the board somebody else's.
  brief(root, 'Web-PAGE2-Edit.md', 'web', '`src/a.ts`');
  for (const args of [['--seat', '--json'], ['--seat'], ['--as'], ['--as', '--strict'], ['--limit']]) {
    const r = alloc(root, ...args);
    assert.equal(r.status, 2, `alloc ${args.join(' ')} exited ${r.status}`);
    assert.match(r.stderr, new RegExp(`${args[0]} needs a value`));
  }
  assert.equal(alloc(root, '--seat', 'web-seat').status, 0);
}));

T('RED-PROOF alloc: a dangling link on the bridge does not take the whole board down', () => {
  // An editor's own lock file (`.#Web-PAGE2-Edit.md`) is exactly this: a link to nothing, ending in .md.
  if (process.platform === 'win32') return; // creating a file link needs extra rights there
  withWorkspace((root) => {
    brief(root, 'Web-PAGE2-Edit.md', 'web', '`src/a.ts`');
    fs.symlinkSync('someone@host.1234', path.join(root, '_handoffs', '.#Web-PAGE2-Edit.md'));
    const r = alloc(root);
    assert.equal(r.status, 0, `alloc exited ${r.status}: ${r.stderr.split('\n').find((l) => /Error/.test(l))}`);
    assert.match(r.stdout, /FIRE NOW/);
  });
});

T('RED-PROOF alloc: a policy that refuses to load is answered with its message, not a stack trace', () => withWorkspace((root) => {
  const file = path.join(root, '_handoffs', '_lanes', 'POLICY.md');
  const good = fs.readFileSync(file, 'utf8');
  /** @type {Array<[string|null, RegExp]>} */
  const cases = [[good.replace('| web | 1 | 9 |', '| web | 1 | none |'), /repo "web" has writers "none"/], ['no table here', /no <!-- table: repos -->/], [null, /POLICY\.md does not exist/]];
  for (const [text, says] of cases) {
    if (text === null) fs.rmSync(file); else fs.writeFileSync(file, text);
    const r = alloc(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, says);
    assert.doesNotMatch(r.stderr, /^\s+at /m, `a stack trace: ${r.stderr.split('\n').find((l) => /^\s+at /.test(l))}`);
  }
}));

T('RED-PROOF alloc: started through a linked directory it still prints the board', () => withWorkspace((root) => {
  brief(root, 'Web-PAGE2-Edit.md', 'web', '`src/a.ts`');
  const link = path.join(root, 'tool');
  fs.symlinkSync(path.dirname(path.dirname(path.dirname(ROUTER))), link, 'junction');
  const r = spawnSync(process.execPath, [path.join(link, 'src', 'bin', 'lane-alloc.mjs')], { env: { ...process.env, PANDORAS_ROOT: root }, encoding: 'utf8' });
  fs.unlinkSync(link); // before the workspace is swept, so no sweep can follow it into this checkout
  assert.equal(r.status, 0);
  assert.match(r.stdout, /FIRE NOW/, `printed ${JSON.stringify(r.stdout.slice(0, 60))} and exited 0`);
}));

T('RED-PROOF alloc: the verify line on the card says what the close will do, for the header and string forms', () => withWorkspace((root) => {
  const file = path.join(root, '_handoffs', '_lanes', 'POLICY.md');
  const good = fs.readFileSync(file, 'utf8');
  brief(root, 'Web-PAGE2-Edit.md', 'web', '`src/a.ts`');
  const verifyLineFor = (form) => {
    fs.writeFileSync(file, good.replace('| web | 1 | 9 | web-seat | - | none | none | - |', `| web | 1 | 9 | web-seat | - | push | ${form} | https://web.example.com |`));
    return alloc(root).stdout.split('\n').find((l) => /│ {2}verify/.test(l));
  };
  // A header-form repo IS probed. The card called it a repo with nothing deployed.
  const header = verifyLineFor('header:/api/status:x-release');
  assert.doesNotMatch(header, /no deployed surface/);
  assert.match(header, /https:\/\/web\.example\.com\/api\/status/);
  assert.match(header, /x-release/);
  // The string form applies no novelty rule (docs/LIVENESS.md), so the card may not promise a refusal.
  assert.doesNotMatch(verifyLineFor('string'), /REFUSES/);
  assert.match(verifyLineFor('string'), /liveness/);
}));

T('RED-PROOF alloc: --json on a long board arrives whole through a pipe', () => withWorkspace((root) => {
  // The process exited before its output had drained, so the reader got the first few hundred
  // kilobytes of a JSON document and exit code 0.
  for (let i = 0; i < 700; i++) brief(root, `Web-LONG${i}-${'x'.repeat(60)}.md`, 'web', '`src/a.ts`');
  const r = alloc(root, '--json', '--limit', '999');
  assert.equal(r.status, 0);
  let cards = null;
  try { cards = JSON.parse(r.stdout).cards.length; } catch { /* cut short */ }
  assert.equal(cards, 700, `${r.stdout.length} bytes arrived and they do not parse`);
}));

T('RED-PROOF alloc: a brief whose filename has a space or other odd characters gets a branch git will create', () => withWorkspace((root) => {
  // The card said FIRE NOW, and `open` failed on the branch name after it had written the claim.
  for (const name of ['Fix login bug.md', 'web~cache-notes.md', 'Two..dots-here.md', 'Web-CEILING1-Raise-It.md']) {
    brief(root, name, 'web', '`src/a.ts`');
    const { branch, checkout } = cardFor(root, name);
    const git = spawnSync('git', ['check-ref-format', '--branch', branch], { encoding: 'utf8' });
    assert.equal(git.status, 0, `${name}: git refuses the branch "${branch}"`);
    assert.doesNotMatch(checkout, /\s/, `${name}: the printed commands name the checkout "${checkout}" unquoted`);
  }
  assert.equal(cardFor(root, 'Web-CEILING1-Raise-It.md').branch, 'ceiling1-raise-it', 'an ordinary name derives exactly what it always did');
}));

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
const redProof = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`SCOPE LANE ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${redProof} of them are RED-PROOF: each once put two lanes on one file, or answered a mistyped alloc as though it were a different one.`);
if (fails.length) throw new Error(`scope-lanes-test.mjs: ${fails.length}/${tests.length} assertion(s) failed — see FAIL lines above.`);
