// scope-declaration-test.mjs — a `Touches:` line that was read shorter than it was written.
//
// `scopeTokens` in lib/briefs.mjs turns a brief's declaration into a list of paths. Every path it
// drops is a file the lane will write and the allocator believes it will not, so a neighbour is
// carded to run beside it on that file. Each RED-PROOF below is a declaration a person would
// naturally write that lost a path, or that read as `none` while naming one.
//
// `holds()` asks the question that matters: after normalising, does the lane hold the file? A reader
// that answers by widening to the whole repo passes, because widening is the safe direction. The
// last assertions hold the other end: prose and other fields around a declaration are not paths.
//
// It throws on failure rather than calling process.exit(), so the runner that imports several of
// these files cannot mask a red with its own later exit call.

import assert from 'node:assert/strict';
import { scopeTokens, MAX_LINE } from '../src/lib/briefs.mjs';
import { normalizeScope, scopesIntersect, WHOLE_REPO } from '../src/lib/scope.mjs';

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

/** The scope the allocator would compare for this text: undeclared and unusable both read as the repo. */
function scopeOf(text) {
  const tokens = scopeTokens(text);
  if (tokens === null) return [WHOLE_REPO];
  if (!tokens.length) return [];
  const s = normalizeScope(tokens, 'web');
  return s.length ? s : [WHOLE_REPO];
}

function holds(text, ...files) {
  const s = scopeOf(text);
  for (const f of files)
    assert.ok(scopesIntersect(s, [f]).intersects, `declared ${JSON.stringify(text.slice(0, 90))}, read as ${JSON.stringify(s.slice(0, 6))}, which does not hold ${f}`);
}

T('RED-PROOF declaration: a bare path beside a backticked one is not dropped', () => {
  holds('Touches: `src/a.ts`, src/b.ts', 'src/a.ts', 'src/b.ts');
  holds('Touches: `src/a.ts` and lib/b.ts (new)', 'src/a.ts', 'lib/b.ts');
  holds('Touches: `src/a.ts` (plus lib/b.ts)', 'lib/b.ts');
  holds('Touches: `src/a.ts`, package.json.', 'package.json');
  holds('Touches: `src/a.ts`, tests', 'tests/x.mjs');
});

T('RED-PROOF declaration: `none` beside a path is not a lane that writes nothing', () => {
  holds('Touches: `none`, src/a.ts', 'src/a.ts');
  // two parentheses on one line: everything between the first and the last read as one note
  holds('Touches: none (so far), then src/a.ts (maybe)', 'src/a.ts');
  holds('Touches: none (so far), `src/a.ts` (maybe)', 'src/a.ts');
  // the note may still carry parentheses of its own
  assert.deepEqual(scopeTokens('Touches: none (checked with `list()` first)'), []);
});

T('RED-PROOF declaration: bare paths joined by a word, or ending the sentence, are held', () => {
  holds('Touches: src/a.ts and lib/b.ts', 'src/a.ts', 'lib/b.ts');
  holds('Touches: src/a.ts, lib/b.ts.', 'src/a.ts', 'lib/b.ts');
  holds('Touches: [src/a.ts](src/a.ts)', 'src/a.ts');
  // and the sentence's full stop costs no precision
  assert.deepEqual(scopeTokens('Touches: src/a.ts, lib/b.ts.'), ['src/a.ts', 'lib/b.ts']);
});

T('RED-PROOF declaration: every item of a list is read, not only the ones that open with a backtick', () => {
  holds('Touches:\n- `src/a.ts`\n- src/b.ts\n- `src/c.ts`', 'src/a.ts', 'src/b.ts', 'src/c.ts');
  holds('**Touches:**\n- `src/a.ts`\n- a new file, `src/b.ts`\n- the helper in `src/c.ts`', 'src/b.ts', 'src/c.ts');
  holds('Touches: these files,\n1. `src/a.ts`\n2. `src/b.ts`', 'src/a.ts', 'src/b.ts');
  holds('**Touches:**\n- `src/a.ts`\n- tests: `test/a.mjs`', 'test/a.mjs');
  holds('- **Touches:** `src/a.ts`\n  - tests: `test/a.mjs`\n- **Model:** medium', 'test/a.mjs');
});

T('RED-PROOF declaration: a second `Touches:` line adds to the first', () => {
  holds('**Touches:** `src/a.ts`\n\ntext\n\n**Touches:** `src/b.ts`', 'src/a.ts', 'src/b.ts');
  // a commented-out template above the real line used to win, and it said `none`
  holds('<!--\nTouches: none\n-->\n\n**Touches:** `src/a.ts`', 'src/a.ts');
});

T('RED-PROOF declaration: a line cut at the length cap reads as the whole repo, never as the part that fitted', () => {
  const paths = Array.from({ length: 200 }, (_, i) => `src/some/long/directory/number${i}.ts`);
  const line = `**Touches:** ${paths.map((p) => `\`${p}\``).join(', ')}`;
  assert.ok(line.length > MAX_LINE, 'fixture: the line is longer than the cap');
  holds(line, paths[0], paths[199]);
  // the same list on a continuation line
  holds(`**Touches:** \`lib/x.ts\`,\n${line.slice(13)}`, 'lib/x.ts', paths[199]);
});

T('RED-PROOF declaration: a backtick that never closes makes the line unreadable, not shorter', () => {
  holds('Touches: `src/a.ts`, `src/b.ts', 'src/a.ts', 'src/b.ts');
});

T('RED-PROOF declaration: a backticked dash declares nothing, and nothing readable is the whole repo', () => {
  // `-` is how LANES.md writes "this lane writes nothing", so this lane's OPEN row held no file at all.
  assert.equal(scopeTokens('Touches: `-`'), null);
  for (const blank of ['\u2014', '...', '?']) assert.equal(scopeTokens(`Touches: ${blank}`), null, `read ${blank} as a path`);
  // the spellings that DO mean the whole repo are declarations, and stay declared
  for (const all of ['.', '`./`', '`/`', '**', '*']) assert.deepEqual(scopeOf(`Touches: ${all}`), [WHOLE_REPO]);
});

T('RED-PROOF declaration: a one-word item, or one that opens like a brief field, is still an item of the list', () => {
  const list = (item) => `**Touches:**\n- \`src/a.ts\`\n- ${item}\n- \`src/z.ts\``;
  for (const [item, file] of [
    ['Makefile', 'Makefile'], ['tests', 'tests/x.mjs'], ['Makefile (new)', 'Makefile'], ['tests: add the pool case', 'tests/x.mjs'], ['the Makefile', 'Makefile'],
    ['model/user.ts', 'model/user.ts'], ['report template `docs/r.md`', 'docs/r.md'], ['status page: `src/status.ts`', 'src/status.ts'],
    ['**new:** `src/n.ts`', 'src/n.ts'], ['**new:** src/n.ts', 'src/n.ts'], ['**new:** `Makefile`', 'Makefile'],
  ]) holds(list(item), 'src/a.ts', file, 'src/z.ts');
  // an item that names no path is stepped over, and does not end the list
  holds(list('**careful:** keep this one small'), 'src/z.ts');
  // the brief's own fields still end it, bold or not
  for (const field of ['**Model:** `medium`', 'Report: `docs/r.md`', '**Folder:** `web/x`', '**Runs beside** (if any): `api`'])
    assert.deepEqual(scopeTokens(list(field)), ['src/a.ts'], field);
});

T('RED-PROOF declaration: a bold field below a finished one-line declaration is the brief\'s next field', () => {
  const read = (text, want) => assert.deepEqual(scopeTokens(text), want, `${JSON.stringify(text)} read as ${JSON.stringify(scopeTokens(text))}`);
  read('**Touches:** none\n- **Reads:** `src/a.ts`', []);
  for (const next of ['**Repo:** `web`', '**Off limits:** `src/pool.ts`', '**Branch:** `main`', '**Reads**: src/b.ts', '**Off limits:**\n  - `src/pool.ts`'])
    read(`**Touches:** \`src/a.ts\`\n- ${next}\n- \`src/z.ts\``, ['src/a.ts']);
});

T('declaration: a bold item still belongs to a list the label line left open', () => {
  holds('**Touches:**\n- `src/a.ts`\n- **new:** `src/n.ts`', 'src/a.ts', 'src/n.ts');
  holds('**Touches:**\n- **new:** `src/n.ts`\n- `src/z.ts`', 'src/n.ts', 'src/z.ts');
  // the label line stops at a comma or a colon, so it is not finished
  holds('**Touches:** `src/a.ts`,\n- **new:** `src/n.ts`', 'src/a.ts', 'src/n.ts');
  holds('**Touches:** files:\n- **new:** `src/n.ts`', 'src/n.ts');
  // indented under the label, or bold with no colon and so no field at all
  holds('**Touches:** `src/a.ts`\n  - **new:** `src/n.ts`', 'src/a.ts', 'src/n.ts');
  holds('**Touches:** `src/a.ts`\n- **src/n.ts** (new)', 'src/a.ts', 'src/n.ts');
});

T('RED-PROOF declaration: a line that is nothing but a path continues the list, ticked or not', () => {
  // The same line in backticks always did.
  for (const next of ['src/b.ts', '  src/b.ts', '- src/b.ts', '* src/b.ts,\n- lib/c.ts'])
    for (const label of ['Touches: `src/a.ts`', '- **Touches:** `src/a.ts`', 'Touches: src/a.ts'])
      holds(`${label}\n${next}`, 'src/a.ts', 'src/b.ts', ...(next.includes('lib') ? ['lib/c.ts'] : []));
  assert.deepEqual(scopeTokens('- **Touches:** `src/a.ts`\n- **Model:** medium\n- src/b.ts'), ['src/a.ts'], 'not past another field');
});

T('RED-PROOF declaration: a bare name joined on by a word, not a comma, is held', () => {
  for (const [rest, file] of [['and Makefile', 'Makefile'], ['and tests', 'tests/x.mjs'], ['plus tests', 'tests/x.mjs'], ['& Makefile', 'Makefile'], ['+ Makefile', 'Makefile'],
    ['(new) and the tests (new)', 'tests/x.mjs'], [', tests (new)', 'tests/x.mjs'], [',\nMakefile', 'Makefile'], [', *', 'any/file.ts']])
    holds(`Touches: \`src/a.ts\` ${rest}`, 'src/a.ts', file);
});

T('RED-PROOF declaration: a command or a snippet quoted inside a note does not take the whole repo', () => {
  for (const note of ['(run `npm test` after)', '(the `foo bar` helper)', '(`export function foo()`)', '(adds `limit: 4`)'])
    assert.deepEqual(scopeOf(`Touches: \`src/a.ts\` ${note}`), ['src/a.ts'], note);
  // but a path with a space in it is a path wherever it stands, and so is anything outside a note
  assert.deepEqual(scopeOf('Touches: `src/a.ts` (and `docs/my notes.md`)'), [WHOLE_REPO]);
  assert.deepEqual(scopeOf('Touches: `src/a.ts`, `my notes`'), [WHOLE_REPO]);
  assert.deepEqual(scopeOf('Touches: `src/a.ts` (new), `my notes` (new)'), [WHOLE_REPO]);
});

T('declaration: prose, notes and neighbouring fields are not read as paths', () => {
  assert.deepEqual(scopeTokens('Touches: `src/a.ts` (new), `src/b.ts` (read first, edit only if cheap).'), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(scopeTokens('Touches: `src/a.ts` and `src/b.ts`, e.g. for the pool'), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(scopeTokens('- **Touches:** `src/a.ts`\n- **Model:** `medium`\n- **Runs beside:** `api`'), ['src/a.ts']);
  assert.deepEqual(scopeTokens('Touches: `src/a.ts`\n- Model: `medium`\n- Folder: `web`'), ['src/a.ts']);
  assert.deepEqual(scopeTokens('- Touches: `src/a.ts`\n- keep `src/z.ts` as it is'), ['src/a.ts'], 'the next item of the list the label itself sits in');
  // a report template further down, in a fence, is an example and not a second declaration
  assert.deepEqual(scopeTokens('Touches: `src/a.ts`\n\n## Report\n\n```\nFiles touched: <list them all>\n```'), ['src/a.ts']);
  // a line with nothing after the label stays undeclared whatever follows it
  assert.equal(scopeTokens('Touches:\n\nTouches: `src/a.ts`'), null);
});

T('declaration: hostile input stays inside two seconds', () => {
  const many = (s, n) => s.repeat(n);
  for (const text of [
    `Touches: none ${many('(', 3900)}`, `Touches: none (${many('a(b)', 900)}`, `Touches: ${many('[', 3900)}`,
    `Touches: \`a/b\`\n${many(`- ${many('(a `b c` ', 400)}\n`, 50)}`, `Touches: \`a/b\` ${many('a - ', 990)}`, `Touches: \`a/b\`\n${many('- the `x y`\n', 20000)}`,
    many('Touches: `a/b`\n', 20000), `Touches: \`a/b\`\n${many('- c/d e\n', 20000)}`, `Touches: \`\n${many('x\n', 20000)}`,
  ]) {
    const t0 = Date.now();
    scopeTokens(text);
    assert.ok(Date.now() - t0 < 2000, `${JSON.stringify(text.slice(0, 30))} took ${Date.now() - t0} ms`);
  }
});

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
const redProof = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`SCOPE DECLARATION ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${redProof} of them are RED-PROOF: each is a declaration that once lost a file its lane was going to write.`);
if (fails.length) throw new Error(`scope-declaration-test.mjs: ${fails.length}/${tests.length} assertion(s) failed — see FAIL lines above.`);
