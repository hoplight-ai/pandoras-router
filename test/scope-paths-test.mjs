// scope-paths-test.mjs — one file, two spellings, and both lanes said FIRE NOW.
//
// Every pair below is two briefs that will write the SAME file. The allocator read one of the two
// spellings as a literal path that exists nowhere, called the scopes disjoint and carded both lanes
// to run at once. Each assertion drives `gather()`, the same read `alloc` and `open` use, over a real
// workspace on disk, and asks one question: may these two run together?
//
// The rule being held is the one in lib/scope.mjs's header: a path that cannot be compared exactly
// is WIDENED, never read as a literal nobody else can match. So the last assertions hold the other
// end: an ordinary path, including Next.js's literal `[id]` and `(group)` directories, stays exact.
//
// It throws on failure rather than calling process.exit(), so the runner that imports several of
// these files cannot mask a red with its own later exit call.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gather } from '../src/bin/lane-alloc.mjs';
import { normalizePath, normalizeScope, pathsIntersect, setWorkspacePrefixes, WHOLE_REPO } from '../src/lib/scope.mjs';
import { encodeScope, decodeScope } from '../src/lib/lanes.mjs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES = path.join(HERE, '..', 'examples');
const PREFIX = '~/work/';

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

/** A workspace with one repo, `web`, and room for nine writers, so only a scope can queue a card. */
function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pandoras-scope-'));
  const lanes = path.join(root, '_handoffs', '_lanes');
  fs.mkdirSync(lanes, { recursive: true });
  for (const f of ['PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(path.join(EXAMPLES, f), path.join(lanes, f));
  fs.writeFileSync(path.join(lanes, 'POLICY.md'), [
    '<!-- table: repos -->', '',
    '| repo | tier | writers | dispatch | port | deploy | verify | url |',
    '|---|---|---|---|---|---|---|---|',
    '| web | 1 | 9 | product | - | none | none | - |', '',
  ].join('\n'));
  return root;
}

/** Card two one-path briefs. `a` and `b` may be functions of the workspace root. */
function cards(a, b) {
  const root = workspace();
  try {
    [a, b].forEach((p, i) => {
      const declared = typeof p === 'function' ? p(root) : p;
      fs.writeFileSync(path.join(root, '_handoffs', `Web-PAIR${i + 1}-Same-File.md`),
        `# pair\n\n## RUN THIS IN\n\n- **Folder:** \`web\`\n- **Touches:** \`${declared}\`\n`);
    });
    const r = gather({ root });
    assert.equal(r.cards.length, 2, 'fixture: both briefs are carded');
    return r.cards;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The one question: two briefs over one file must never both say FIRE NOW. */
function serializes(what, a, b) {
  const both = cards(a, b);
  const now = both.filter((c) => !c.firesAfter);
  assert.equal(now.length, 1, `${what}: ${now.length} lanes say FIRE NOW on one file, scopes ${both.map((c) => JSON.stringify(c.scope)).join(' and ')}`);
}

T('RED-PROOF scope path: a backslash separator is the same file as the forward-slash spelling', () => {
  serializes('src\\lib\\a.ts', 'src\\lib\\a.ts', 'src/lib/a.ts');
  serializes('.\\src\\lib', '.\\src\\lib\\', 'src/lib/a.ts');
  // A backslash in front of punctuation may be an escape or a separator; both readings are held.
  serializes('app/\\[id\\]', 'app/\\[id\\]/page.tsx', 'app/[id]/page.tsx');
  serializes('app\\[id]', 'app\\[id]\\page.tsx', 'app/[id]/page.tsx');
});

T('RED-PROOF scope path: a `?` glob is held against the files it matches', () => {
  serializes('src/?.ts', 'src/?.ts', 'src/a.ts');
});

T('RED-PROOF scope path: a brace glob is held against the files it matches', () => {
  serializes('src/{a,b}.ts', 'src/{a,b}.ts', 'src/b.ts');
  serializes('{src,lib}/a.ts', '{src,lib}/a.ts', 'lib/a.ts');
});

T('RED-PROOF scope path: `..` after a glob is not resolved as though the glob were one directory', () => {
  // `**` stands for any depth, so `src/**/../x.ts` reaches `src/q/x.ts`. It read as `src/x.ts`.
  serializes('src/**/../x.ts', 'src/**/../x.ts', 'src/q/x.ts');
  serializes('src/{a,../lib}/x.ts', 'src/{a,../lib}/x.ts', 'lib/x.ts');
});

T('RED-PROOF scope path: an absolute path into this workspace is the repo file it names', () => {
  serializes('<workspace>/web/src/a.ts', (root) => path.join(root, 'web', 'src', 'a.ts'), 'src/a.ts');
  serializes('<workspace>/web', (root) => path.join(root, 'web'), 'src/a.ts');
});

T('RED-PROOF scope path: a home-directory path nobody configured is the whole repo, not a folder named ~', () => {
  serializes('~/elsewhere/web/src/a.ts', '~/elsewhere/web/src/a.ts', 'src/a.ts');
});

T('RED-PROOF scope path: dots after a workspace prefix are resolved before the repo name is looked for', () => {
  setWorkspacePrefixes([PREFIX]);
  for (const raw of [`${PREFIX}./web/app`, `${PREFIX}api/../web/app`])
    assert.equal(normalizePath(raw, 'web'), 'app', `failed on ${raw}`);
  // and a path the prefix puts in another folder is outside this repo, which is the whole repo
  assert.equal(normalizePath(`${PREFIX}api/src/a.ts`, 'web'), WHOLE_REPO);
});

T('RED-PROOF scope path: a line reference or a quote around a path does not hide the file', () => {
  serializes('src/a.ts:10-40', 'src/a.ts:10-40', 'src/a.ts');
  serializes('src/a.ts#L10', 'src/a.ts#L10', 'src/a.ts');
  serializes('"src/a.ts"', '"src/a.ts"', 'src/a.ts');
});

T('RED-PROOF scope path: an invisible character pasted into a path does not hide the file', () => {
  serializes('zero-width space', 'src/a.ts\u200b', 'src/a.ts');
  serializes('zero-width joiner mid-path', 'src/\u2060a.ts', 'src/a.ts');
});

T('RED-PROOF scope path: composed and decomposed accents are one name', () => {
  assert.equal(pathsIntersect('src/caf\u00e9.ts', 'src/cafe\u0301.ts', { caseInsensitive: false }), true);
  serializes('caf\u00e9 in two unicode forms', 'src/caf\u00e9.ts', 'src/cafe\u0301.ts');
});

T('RED-PROOF scope path: two paths in one pair of backticks are both held', () => {
  serializes('`src/a.ts, lib/b.ts`', 'src/a.ts, lib/b.ts', 'lib/b.ts');
  serializes('`src/a.ts lib/b.ts`', 'src/a.ts lib/b.ts', 'lib/b.ts');
});

T('RED-PROOF scope path: a path with a space holds the same file after the ledger is read back', () => {
  // LANES.md separates scopes with spaces, so `docs/my notes.md` came back as `docs/my` and
  // `notes.md`, and an OPEN lane stopped holding the file it was opened to write.
  const declared = normalizeScope(['docs/my notes.md'], 'web');
  const readBack = decodeScope(encodeScope(declared));
  assert.ok(readBack.some((p) => pathsIntersect(p, 'docs/my notes.md')), `declared ${JSON.stringify(declared)}, read back ${JSON.stringify(readBack)}`);
  assert.deepEqual(readBack, declared);
});

T('scope path: an ordinary path stays exact, including literal bracket and paren directories', () => {
  for (const p of ['app/[id]/page.tsx', 'app/[[...slug]]/page.tsx', 'app/(group)/page.tsx', 'app/@modal/(.)photo/page.tsx', 'src/routes/$id.tsx', 'src/+page.svelte', '.github/workflows/ci.yml', 'a-b_c.d/e~f'])
    assert.equal(normalizePath(p, 'web'), p, `widened ${p}`);
  const both = cards('app/[id]/page.tsx', 'app/[slug]/page.tsx');
  assert.equal(both.filter((c) => !c.firesAfter).length, 2, 'two different literal directories still run side by side');
});

T('RED-PROOF scope path: a path that still opens with the repo\'s own name is held with it and without it', () => {
  // `./web/x` in repo `web` is the repo spelled from the workspace, or a folder of the repo's own name,
  // which is how a Python package is laid out. The text does not say which.
  const pairs = [['./web/src/a.ts', 'src/a.ts'], ['/web/src/a.ts', 'src/a.ts'], ['web/web/core.py', 'web/core.py'], ['./web/core.py', 'web/web/core.py'], ['web/web/web/x.py', 'web/x.py']];
  for (const [a, b] of pairs) {
    const [x, y] = [normalizeScope([a], 'web'), normalizeScope([b], 'web')];
    assert.ok(x.some((p) => y.some((q) => pathsIntersect(p, q))), `${a} reads as ${JSON.stringify(x)}, ${b} as ${JSON.stringify(y)}: two lanes on one file`);
  }
  assert.deepEqual(normalizeScope(['./web'], 'web'), [WHOLE_REPO]);
  assert.deepEqual(normalizeScope(['web/src/a.ts', './website/b.ts'], 'web'), ['src/a.ts', 'website/b.ts'], 'an ordinary path has one reading');
});

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
const redProof = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`SCOPE PATH ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${redProof} of them are RED-PROOF: each is a pair of spellings of one file that once carded two lanes to write it at the same time.`);
if (fails.length) throw new Error(`scope-paths-test.mjs: ${fails.length}/${tests.length} assertion(s) failed — see FAIL lines above.`);
