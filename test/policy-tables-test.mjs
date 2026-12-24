// policy-tables-test.mjs: a policy table is read whole or refused, never read in part.
//
// WHY. md-table.mjs refuses a missing marker because "silently reading zero rows out of a policy file
// is how a router ends up with no policy and no complaint". The same thing happened one row at a
// time: a row under a stray blank line, a row missing its leading pipe, a second table under the same
// marker, and every cell past the last column were each dropped with no complaint. In the exclusive
// table a dropped row is a path nobody holds alone, so two lanes that must serialize both fire. In
// the build column a dropped cell is half of a pipeline, run as though it were the whole command.
//
// The first section is end to end: a workspace from examples/, two briefs that share a directory the
// policy makes exclusive, and the real `alloc` and `check` run as child processes. The rest reads
// loadPolicy and readTable directly. Every fixture lives under os.tmpdir() and is removed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readTable } from '../src/lib/md-table.mjs';
import { loadPolicy } from '../src/lib/policy.mjs';
import { checkWorkspace } from '../src/lib/check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES = path.join(HERE, '..', 'examples');
const ROUTER = path.join(HERE, '..', 'src', 'bin', 'router.mjs');

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- fixtures

const example = (name) => fs.readFileSync(path.join(EXAMPLES, name), 'utf8');

/** The example policy with `from` replaced by `to`. A premise failure names the row that moved. */
function policyText(from, to) {
  const text = example('POLICY.md');
  assert.ok(text.includes(from), `premise: examples/POLICY.md still carries ${from}`);
  return text.replace(from, () => to);
}

/** A workspace from examples/ with this POLICY.md, handed to `fn` and removed afterwards. */
function withWorkspace(policy, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-tables-'));
  try {
    const lanes = path.join(root, '_handoffs', '_lanes');
    fs.mkdirSync(lanes, { recursive: true });
    for (const f of ['PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(EXAMPLES, f), path.join(lanes, f));
    fs.writeFileSync(path.join(lanes, 'POLICY.md'), policy);
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const load = (policy) => withWorkspace(policy, (root) => loadPolicy(root));
const router = (root, ...args) => spawnSync(process.execPath, [ROUTER, ...args], { encoding: 'utf8', env: { ...process.env, PANDORAS_ROOT: root } });

/** Two briefs on `api`, one file each, both inside src/gen. */
function twoBriefs(root) {
  for (const [name, file] of [['Api-GENA1-First', 'src/gen/a.ts'], ['Api-GENB1-Second', 'src/gen/b.ts']]) {
    fs.writeFileSync(path.join(root, '_handoffs', `${name}.md`), `# ${name}\n\n**RUN THIS IN:** \`api\`\n**Touches:** \`${file}\`\n\nWork.\n`);
  }
}

/** Every way the same row, `api` holding src/gen alone, was dropped without a word. */
const EXCLUSIVE = '| `api` | `db/functions` |';
const DROPPED = {
  'under a blank line': policyText('| `web` | `package.json` |', '| `web` | `package.json` |\n\n| `api` | `src/gen` |'),
  'missing its leading pipe': policyText(EXCLUSIVE, `${EXCLUSIVE}\n\`api\` | \`src/gen\` |`),
  'in a second table with the same marker': `${example('POLICY.md')}\n<!-- table: exclusive -->\n\n| repo | path |\n|---|---|\n| \`api\` | \`src/gen\` |\n`,
  'as a second path on one row': policyText(EXCLUSIVE, '| `api` | `db/functions` | `src/gen` |'),
  'under a commented-out row': policyText(EXCLUSIVE, `${EXCLUSIVE}\n<!-- | \`api\` | \`old\` | -->\n| \`api\` | \`src/gen\` |`),
  'under a line of prose': policyText(EXCLUSIVE, `${EXCLUSIVE}\nGenerated code:\n| \`api\` | \`src/gen\` |`),
};

// ---------------------------------------------------------------- end to end

T('premise: with the src/gen row written properly, one lane fires and the other is queued', () => {
  withWorkspace(policyText(EXCLUSIVE, `${EXCLUSIVE}\n| \`api\` | \`src/gen\` |`), (root) => {
    twoBriefs(root);
    const r = router(root, 'alloc');
    assert.match(r.stdout, /CARDS-NOW\t1\b/, r.stdout || r.stderr);
    assert.equal(router(root, 'check').status, 0);
  });
});

for (const [how, policy] of Object.entries(DROPPED)) {
  T(`RED-PROOF an exclusive row ${how} is never dropped in silence: alloc does not fire both lanes, and check names the table`, () => {
    withWorkspace(policy, (root) => {
      twoBriefs(root);
      const a = router(root, 'alloc');
      assert.doesNotMatch(a.stdout, /CARDS-NOW\t2\b/, `the row ${how} was dropped, so two lanes fired into one exclusive directory`);
      const c = router(root, 'check');
      assert.notEqual(c.status, 0, `check called this workspace OK:\n${c.stdout}`);
      assert.match(c.stdout, /exclusive/, 'check did not name the table');
    });
  });
}

T('RED-PROOF two exclusive paths written in one cell are refused, not read as one path that matches nothing', () => {
  for (const cell of ['`db/functions` `src/gen`', 'db/functions, src/gen', '`db/functions`, `src/gen`']) {
    withWorkspace(policyText(EXCLUSIVE, `| \`api\` | ${cell} |`), (root) => {
      twoBriefs(root);
      assert.doesNotMatch(router(root, 'alloc').stdout, /CARDS-NOW\t2\b/, `${cell} was read as one path, so two lanes fired into one exclusive directory`);
      assert.ok(checkWorkspace(root).problems.some((p) => /one path per row/.test(p.message)), `check said nothing about ${cell}`);
    });
  }
});

T('RED-PROOF two exclusive paths in one cell are refused however they are separated, and a path with a space in it still loads', () => {
  for (const cell of ['db/functions,src/gen', 'db/functions src/gen', 'db/functions; src/gen', 'db/functions and src/gen', 'db/functions<br>src/gen', '`db/functions src/gen`', 'schema.sql seed.sql', 'package.json and yarn.lock']) {
    assert.throws(() => load(policyText(EXCLUSIVE, `| \`api\` | ${cell} |`)), /one path per row/, `${cell} was read as one path`);
  }
  for (const cell of ['docs/Meeting notes.md', 'Release 1.2 notes.md', 'My Files', 'src/a+b', 'src/@scope/x (old)']) {
    assert.ok(load(policyText(EXCLUSIVE, `| \`api\` | \`${cell}\` |`)).repos.get('api').exclusive.includes(cell), `${cell} is one path`);
  }
});

// ---------------------------------------------------------------- a marker, and a sentence about one

T('RED-PROOF a sentence that quotes a marker does not block the workspace, before the table or after it', () => {
  const sentence = 'The `<!-- table: exclusive -->` marker anchors the exclusive table.';
  const cases = {
    'after the table': `${example('POLICY.md')}\n${sentence}\n`,
    'before the table': policyText('## Seats', `${sentence}\n\n## Seats`),
    'in front of a table of its own': policyText('## Seats', `Each table has a marker such as \`<!-- table: exclusive -->\`:\n\n| name | read by |\n|---|---|\n| x | y |\n\n## Seats`),
    'with no backticks': `${example('POLICY.md')}\nThe <!-- table: exclusive --> marker anchors the table above.\n`,
    'as a placeholder': `${example('POLICY.md')}\nA marker is \`<!-- table: name -->\`.\n`,
    'as a comment that only starts with the word': `${example('POLICY.md')}\n<!-- tables below -->\n`,
  };
  for (const [where, policy] of Object.entries(cases)) {
    withWorkspace(policy, (root) => {
      const { problems } = checkWorkspace(root);
      assert.deepEqual(problems.map((p) => p.message), [], `a marker quoted ${where} was read as a marker`);
      assert.deepEqual(loadPolicy(root).repos.get('api').exclusive, load(example('POLICY.md')).repos.get('api').exclusive);
    });
  }
});

T('a real marker whose table is not directly under it is still refused, never read as a sentence', () => {
  const M = '<!-- table: exclusive -->';
  for (const [what, to] of Object.entries({
    'prose under it': `${M}\n\nOne lane at a time.`,
    'words after it': `${M} (one lane at a time)`,
    'words around it': `Exclusive: ${M} (one lane at a time)`,
    'backticks around it': `\`${M}\``,
  })) {
    assert.throws(() => load(policyText(M, to)), /exclusive/, `${what}: the table was dropped in silence`);
  }
  assert.throws(() => load(`${example('POLICY.md')}\n${M}\n\nMore of them:\n\n| repo | path |\n|---|---|\n| \`api\` | \`src/gen\` |\n`), /twice/, 'a second table was dropped in silence');
  assert.deepEqual(load(policyText(M, `Exclusive: ${M}`)).repos.get('api').exclusive, load(example('POLICY.md')).repos.get('api').exclusive, 'words before the marker always loaded');
});

T('RED-PROOF a marker dressed up as a mention, when it is the only one for its table, is refused and not dropped', () => {
  const M = '<!-- table: exclusive -->';
  for (const to of [
    `Marker: \`${M}\``,
    `### Paths \`${M}\``,
    `Exclusive ${M}\n\n### The list`,
    `Marker: \`${M}\`\n\n### The list`,
    `Example:\n\n\`\`\`\n${M}\n\n| repo | path |\n|---|---|\n| \`web\` | \`x\` |\n\`\`\`\n\nMarker: \`${M}\``,
  ]) {
    withWorkspace(policyText(M, to), (root) => {
      assert.throws(() => loadPolicy(root), /exclusive/, `the exclusive table under ${JSON.stringify(to)} was dropped in silence`);
      assert.notDeepEqual(checkWorkspace(root).problems, []);
    });
  }
  // The table left out, and a sentence about it: nothing was dropped, so nothing is refused.
  const without = example('POLICY.md').replace(/<!-- table: exclusive -->\n\n(\|.*\n)+/, '').replace('## Seats', () => `This file has no \`${M}\` table.\n\n## Seats`);
  assert.deepEqual(load(without).repos.get('api').exclusive, []);
});

T('RED-PROOF a marker shown in a fenced example is not a marker, before the real table or after it', () => {
  const M = '<!-- table: exclusive -->';
  const block = (marker, open, close = open) => `${open}\n${marker}\n\n| repo | path |\n|---|---|\n| \`web\` | \`x\` |\n${close}\n`;
  const real = load(example('POLICY.md'));
  const cases = {
    'after the table': `${example('POLICY.md')}\nTo hold a path:\n\n${block(M, '```markdown', '```')}`,
    'before the table': policyText('## Seats', `${block(M, '```')}\n## Seats`),
    'fenced with tildes': `${example('POLICY.md')}\n${block(M, '~~~')}`,
    'after a one-line code span that is not a fence': policyText('## Seats', `\`\`\`npm test\`\`\`\n\n${block(M, '```')}\n## Seats`),
    'with a tilde line inside it': policyText('## Seats', `${block(M, '```\n~~~', '```')}\n## Seats`),
    'as a placeholder': `${example('POLICY.md')}\n${block('<!-- table: name -->', '```')}`,
  };
  for (const [where, policy] of Object.entries(cases)) {
    withWorkspace(policy, (root) => {
      assert.deepEqual(checkWorkspace(root).problems.map((p) => p.message), [], `an example ${where}`);
      for (const repo of ['api', 'web']) assert.deepEqual(loadPolicy(root).repos.get(repo).exclusive, real.repos.get(repo).exclusive, `an example ${where} was read as the table`);
    });
  }
});

T('RED-PROOF a marker misspelled in more than one letter is named by check too', () => {
  for (const marker of ['<!-- table: exclusive paths -->', '<!-- tabel: exclusive -->', '<!-- table: exclusive (optional) -->', '<!-- exclusive -->']) {
    withWorkspace(policyText('<!-- table: exclusive -->', marker), (root) => {
      const { problems } = checkWorkspace(root);
      assert.ok(problems.some((p) => p.message.includes(marker)), `check said nothing about ${marker}, and the table under it is read by nothing`);
    });
  }
  withWorkspace(`${example('POLICY.md')}\n## Notes\n\n<!-- table of contents -->\n\n| x | y |\n|---|---|\n| 1 | 2 |\n`, (root) => {
    assert.deepEqual(checkWorkspace(root).problems, [], 'a comment that is not a marker was called one');
  });
});

T('RED-PROOF a column that only starts with the word build is not a misspelled build column', () => {
  withWorkspace(policyText('| url | build |', '| url | build notes |'), (root) => {
    assert.deepEqual(checkWorkspace(root).problems.map((p) => p.message), []);
  });
});

T('RED-PROOF a misspelled table marker is named by check: the table under it is read by nothing', () => {
  withWorkspace(policyText('<!-- table: exclusive -->', '<!-- table: exclusives -->'), (root) => {
    const hit = checkWorkspace(root).problems.find((p) => /exclusives/.test(p.message));
    assert.ok(hit, 'check said nothing about a table no command reads');
    assert.match(hit.file, /POLICY\.md$/);
  });
  withWorkspace(policyText('<!-- table: exclusive -->', '<!-- table exclusive -->'), (root) => {
    assert.ok(checkWorkspace(root).problems.some((p) => /table exclusive/.test(p.message)), 'a marker missing its colon was not named');
  });
});

T('RED-PROOF a repos table whose build column is misspelled is named by check, because the repo is built with npm instead', () => {
  withWorkspace(policyText('| url | build |', '| url | builds |'), (root) => {
    assert.ok(checkWorkspace(root).problems.some((p) => /"builds"/.test(p.message)), 'the declared build command is ignored and check said OK');
  });
});

// ---------------------------------------------------------------- the build column

T('RED-PROOF a build value carrying a pipe is refused by name at load, not cut at the pipe and run', () => {
  for (const [value, what] of [['pnpm build | tee log', 'a bare pipe'], ['`pnpm build \\| tee log`', 'an escaped pipe']]) {
    const policy = policyText('https://repo-a.example.com | `cargo build --release` |', `https://repo-a.example.com | ${value} |`);
    let got = null;
    try { got = load(policy).repos.get('repo-a').build; } catch (e) {
      assert.match(e.message, /repo-a/, `${what} was refused without naming the row: ${e.message}`);
      continue;
    }
    assert.fail(`${what} loaded, and the close would run ${JSON.stringify(got?.label)}`);
  }
});

// ---------------------------------------------------------------- the liveness table

T('RED-PROOF a liveness row with no expect value is refused, not read as "a 200 is enough"', () => {
  const row = '| `repo-a` | https://repo-a.example.com/health | `build-ok` | `basic:PANDORAS_REPO_A_PROBE_AUTH` | 8000 |';
  const cases = {
    'a misspelled expect column': ['| repo | url | expect | auth | timeout |', '| repo | url | expects | auth | timeout |'],
    'a row that stops after the url': [row, '| `repo-a` | https://repo-a.example.com/health |'],
    'a blank expect cell': [row, row.replace('`build-ok`', '')],
  };
  for (const [what, [from, to]] of Object.entries(cases)) {
    assert.throws(() => load(policyText(from, to)), /expect/, `${what} loaded, so any page answering 200 grades live yes`);
  }
  assert.equal(load(example('POLICY.md')).repos.get('web').liveness.expect, null, '"-" is still how a row asks for a 200 and nothing more');
});

T('RED-PROOF a liveness timeout longer than a Node timer can hold is refused; it used to fire after 1 ms', () => {
  assert.throws(() => load(policyText('| 8000 |', '| 9999999999 |')), /timeout "9999999999"/);
  assert.equal(load(policyText('| 8000 |', '| 2147483647 |')).repos.get('repo-a').liveness.timeoutMs, 2147483647);
});

// ---------------------------------------------------------------- the repos table

T('RED-PROOF a port that is not a port number is refused; the card used to print "port NaN"', () => {
  for (const bad of ['abc', '', '0', '99999', '51.5']) {
    assert.throws(() => load(policyText('| 5173 |', `| ${bad} |`)), /"web" has port/, `port "${bad}" loaded`);
  }
  assert.equal(load(example('POLICY.md')).repos.get('docs').port, null, '"-" still means no dev server');
});

T('RED-PROOF a repos table with no port column is told the column is missing, not that a port is "undefined"', () => {
  assert.throws(() => load(policyText('| dispatch | port |', '| dispatch | prt |')), (/** @type {any} */ e) => {
    assert.doesNotMatch(e.message, /undefined/);
    assert.match(e.message, /no "port" column/);
    return true;
  });
});

T('RED-PROOF a password is not repeated from a url with no scheme, or from a row quoted whole', () => {
  const url = '| https://web.example.com | - |';
  for (const [to, why] of [
    ['| probe:hunter2@web.example.com | - |', /must be an absolute http\(s\) URL/],
    ['| probe:hun/hunter2@web.example.com | - |', /must be an absolute http\(s\) URL/],
    ['| https://probe:hunter2@web.example.com | - | extra |', /extra would be dropped/],
  ]) {
    assert.throws(() => load(policyText(url, String(to))), (/** @type {any} */ e) => {
      assert.match(e.message, /** @type {RegExp} */ (why));
      assert.doesNotMatch(e.message, /hunter2/, `the refusal printed the password: ${to}`);
      return true;
    });
  }
});

T('RED-PROOF a repos row with no repo name is refused, not skipped', () => {
  assert.throws(() => load(policyText('| `docs` | 3 |', '|  | 3 |')), /no repo name/);
  assert.equal(load(policyText('| `docs` | 3 |', '| | | | | | | | | |\n| `docs` | 3 |')).repos.size, 4, 'a wholly blank spacer row still means nothing');
});

T('RED-PROOF a url with no host, or carrying a username and password, is refused, and the password is not repeated', () => {
  const inRepos = (url) => policyText('| https://web.example.com | - |', `| ${url} | - |`);
  const inLiveness = (url) => policyText('| https://web.example.com/ |', `| ${url} |`);
  for (const at of [inRepos, inLiveness]) {
    assert.throws(() => load(at('https://')), /must be an absolute http\(s\) URL/, 'a scheme with no host loaded');
    assert.throws(() => load(at('https://probe:hunter2@web.example.com')), (/** @type {any} */ e) => {
      assert.match(e.message, /username or password/);
      assert.doesNotMatch(e.message, /hunter2/, 'the refusal printed the password');
      return true;
    }, 'a url carrying a password loaded, and cards and verdicts print the url');
  }
});

T('RED-PROOF a trap column that is misspelled is refused; the card used to print "TRAP undefined"', () => {
  assert.throws(() => load(policyText('| repo | trap |', '| repo | traps |')), /no trap/);
});

// ---------------------------------------------------------------- the reader

T('readTable: an escaped pipe is a pipe in the cell, and a blank trailing cell is not an extra one', () => {
  const rows = readTable('<!-- table: t -->\n\n| a | b |\n|---|---|\n| one \\| two | three |\n| four | five | |\n', 't');
  assert.deepEqual(rows.map((r) => [r.a, r.b]), [['one | two', 'three'], ['four', 'five']]);
});

T('readTable: prose, a heading or another marked table may follow a table with or without a blank line', () => {
  const t = (after) => readTable(`<!-- table: t -->\n\n| a |\n|---|\n| 1 |\n${after}`, 't').length;
  assert.equal(t('\nSome prose.\n\n| x | y |\n|---|---|\n| 1 | 2 |\n'), 1, 'an unmarked table of its own is not a stray row');
  assert.equal(t('## Heading\n'), 1);
  assert.equal(t('\n<!-- table: u -->\n\n| a |\n|---|\n| 1 |\n'), 1);
});

T('RED-PROOF readTable: a row left behind by a comment, a sentence, a heading or a blank line is refused, however it is written', () => {
  const read = (after) => readTable(`<!-- table: t -->\n\n| a | b |\n|---|---|\n| 1 | 2 |\n${after}`, 't').length;
  for (const after of [
    '<!-- note -->\n| 3 | 4 |\n',
    '<!-- | 9 | 9 | -->\n| 3 | 4 |\n',
    '\n<!-- note -->\n| 3 | 4 |\n',
    'More:\n| 3 | 4 |\n',
    '\nMore:\n\n| 3 | 4 |\n',
    '\n3 | 4 |\n',
    '<!-- note -->\n3 | 4\n',
    '\n### More\n\n| 3 | 4 |\n',
    '\n| 3 | 4 |\n| | |\n',
    '\n> | 3 | 4\n',
    '\n```\n| 5 | 6 |\n```\n\n| 3 | 4 |\n',
  ]) {
    assert.throws(() => read(after), /ignored/, `the row was dropped in silence: ${JSON.stringify(after)}`);
  }
});

T('a table that is itself fenced is read as it always was, and a row cut off inside the same fence is still refused', () => {
  const fenced = (after) => readTable(`\`\`\`\n<!-- table: t -->\n\n| a | b |\n|---|---|\n| 1 | 2 |\n${after}\`\`\`\n\nMore.\n`, 't').length;
  assert.equal(fenced(''), 1);
  assert.throws(() => fenced('\n| 3 | 4 |\n'), /ignored/);
});

T('RED-PROOF readTable: what is not a row is not refused as one', () => {
  const read = (after) => readTable(`<!-- table: t -->\n\n| a | b |\n|---|---|\n| 1 | 2 |\n${after}`, 't').length;
  for (const after of [
    '## Env | secrets\n',
    '\nRun `a | b` to list them.\n',
    '\n<!--\n| 3 | 4 |\n-->\n',
    '\nTo add one:\n\n```\n| 3 | 4 |\n```\n',
    '\n| x | y\n|---|---\n| 1 | 2\n',
    '\nTo add one:\n\n~~~\n| 3 | 4 |\n~~~\n',
    '\n> | x | y |\n> |---|---|\n> | 1 | 2 |\n',
    '\r\n## Next\r\n',
  ]) {
    assert.equal(read(after), 1, JSON.stringify(after));
  }
});

T('RED-PROOF readTable: one column named twice is refused, because the second would replace the first', () => {
  assert.throws(() => readTable('<!-- table: t -->\n\n| repo | path | path |\n|---|---|---|\n| a | b | c |\n', 't'), /"path"/);
});

// ---------------------------------------------------------------- run

let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
console.log('');
console.log(`POLICY TABLES ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${tests.filter((t) => t.name.startsWith('RED-PROOF')).length} of them are RED-PROOF: each asserts that something wrong in the file is named, so reading past it again turns them red.`);
if (fails.length) {
  throw new Error(`policy-tables-test.mjs: ${fails.length}/${tests.length} assertion(s) failed — see FAIL lines above.`);
}
