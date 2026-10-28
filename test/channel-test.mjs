// channel-test.mjs — the shared claims channel, table-scoped entries and exclusive groups.
//
// THE DEFECT THIS SUITE PINS. A repo with a second builder this router does not dispatch (another
// agent product, a hosted coding service) had no way to see that builder's work in progress, and that
// builder had no way to see the router's lanes: the claims ledger lives on one machine. A file-path
// scope also could not say "this lane changes the users table", so a migration that created a table
// collided with nothing. Every RED-PROOF below fails on the router before the channel existed.
//
// The pure assertions come first. The last section drives the git transport against a bare remote
// in a temp dir: no network, no secrets, nothing deleted outside that dir. Throws on failure.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizePath, normalizeScope, pathsIntersect, scopesIntersect, applyExclusive, isWellFormedTable, MIGRATION_DIR } from '../src/lib/scope.mjs';
import { parseChannel, addRow, removeRow, channelConflicts, initialChannelText, renderChannel, CHANNEL_EXPIRE_HOURS } from '../src/lib/channel.mjs';
import { readChannel, publishClaim, releaseChannelClaim, writeChannel, DEPLOY_OFF_FILES } from '../src/lib/channel-git.mjs';
import { allocate } from '../src/lib/alloc.mjs';
import { loadPolicy } from '../src/lib/policy.mjs';
import { checkWorkspace } from '../src/lib/check.mjs';

/** @type {Array<{name:string, fn:() => void}>} */
const tests = [];
/** @param {string} name @param {() => void} fn */
const T = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- table scope (parity with the private sibling)
T('PARITY table scope: db:<schema>.<table> normalizes lower-case, meets its schema, never a file path', () => {
  assert.equal(normalizePath('db:App.Users', null), 'db:app.users');
  assert.ok(pathsIntersect('db:app', 'db:app.users'));
  assert.ok(!pathsIntersect('db:app.users', 'db:app.orders'));
  assert.ok(!pathsIntersect('db:app.users', 'app/users.ts'));
  assert.ok(pathsIntersect('.', 'db:app.users'));
});
T('PARITY table scope: a table entry that does not parse widens to every table', () => {
  assert.equal(normalizePath('db:app.us-ers', null), 'db:*');
});
T('PARITY exclusive group: two member folders of one group collide; without the group they do not', () => {
  const groups = new Map([['db/migrations', 'seq'], ['db/held', 'seq']]);
  const a = applyExclusive(['db/migrations/1.sql'], ['db/held'], groups).scope;
  const b = applyExclusive(['db/held/2.sql'], ['db/held'], groups).scope;
  assert.ok(a.some((x) => b.some((y) => pathsIntersect(x, y))), `${a} vs ${b}`);
  const a0 = applyExclusive(['db/migrations/1.sql'], ['db/held']).scope;
  const b0 = applyExclusive(['db/held/2.sql'], ['db/held']).scope;
  assert.ok(!a0.some((x) => b0.some((y) => pathsIntersect(x, y))));
});
T('RED-PROOF table scope: `db:app.*` is the schema, never the whole repo', () => {
  assert.equal(normalizePath('db:app.*', 'web'), 'db:app');
  assert.equal(normalizePath('db:', 'web'), 'db:*');
});
T('table scope: the four shapes, and a table in any schema', () => {
  assert.ok(isWellFormedTable('db:app.users'));
  assert.ok(isWellFormedTable('db:app'));
  assert.ok(isWellFormedTable('db:*'));
  assert.ok(isWellFormedTable('db:*.users'));
  assert.ok(!isWellFormedTable('db:a.b.c'));
  assert.ok(pathsIntersect('db:*.users', 'db:app.users'));
  assert.ok(!pathsIntersect('db:app.users', 'db:billing.users'));
});
T('table scope: tables declared beside files collide only on the shared table', () => {
  const a = normalizeScope(['src/x.ts', 'db:app.users'], 'web');
  assert.ok(scopesIntersect(a, normalizeScope(['db:app.users'], 'web')).intersects);
  assert.ok(!scopesIntersect(a, normalizeScope(['db:app.orders', 'src/y.ts'], 'web')).intersects);
});
T('table scope: conventional migration folders are recognised', () => {
  for (const p of ['db/migrations/1.sql', 'web/supabase/migrations/2.sql', 'prisma/migrations/x']) assert.ok(MIGRATION_DIR.test(p), p);
  assert.ok(!MIGRATION_DIR.test('src/migrationsHelper.ts'));
});
T('exclusive group: a lane wider than a member carries the token too', () => {
  assert.ok(applyExclusive(['db'], [], new Map([['db/migrations', 'seq']])).scope.includes('exclusive:seq'));
});

// ---------------------------------------------------------------- policy
T('policy: the exclusive table reads an optional group column, and a channel on main is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-channel-policy-'));
  try {
    fs.mkdirSync(path.join(dir, '_handoffs', '_lanes'), { recursive: true });
    const base = fs.readFileSync(new URL('../examples/POLICY.md', import.meta.url), 'utf8');
    const repo = [...loadPolicyFrom(dir, base).repos.keys()][0];
    const withRows = (branch) => `${base}\n\n<!-- table: channels -->\n\n| repo | remote | branch | file |\n|---|---|---|---|\n| ${repo} | origin | ${branch} | CLAIMS.md |\n`;
    const p = loadPolicyFrom(dir, withRows('claims'));
    assert.deepEqual(p.repos.get(repo).channel, { remote: 'origin', branch: 'claims', file: 'CLAIMS.md' });
    assert.throws(() => loadPolicyFrom(dir, withRows('main')), /would deploy/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
/** @param {string} dir @param {string} text */
function loadPolicyFrom(dir, text) {
  fs.writeFileSync(path.join(dir, '_handoffs', '_lanes', 'POLICY.md'), text);
  return loadPolicy(dir);
}

// ---------------------------------------------------------------- channel text
const NOW = Date.parse('2026-10-27T23:00:00Z');
const OTHER = { id: 'other-20261027-users', builder: 'other-agent', opened: '2026-10-27T22:00:00Z', paths: ['src/users.ts'], tables: ['db:app.users', 'db:app.user_log'], what: 'users table' };

T('channel: a fresh file has no rows, and a row added parses back exactly', () => {
  const t = addRow(initialChannelText('web'), OTHER);
  const [r] = parseChannel(t, { now: NOW }).rows;
  assert.equal(r.id, OTHER.id);
  assert.deepEqual(r.tables, OTHER.tables);
  assert.equal(r.expired, false);
  assert.deepEqual(parseChannel(initialChannelText('web'), { now: NOW }).rows, []);
});
T('RED-PROOF channel: the same id twice is refused', () => {
  assert.throws(() => addRow(addRow(initialChannelText('web'), OTHER), OTHER), /already open/);
});
T(`channel: a row older than ${CHANNEL_EXPIRE_HOURS}h is expired and blocks nobody`, () => {
  const rows = parseChannel(addRow(initialChannelText('web'), { ...OTHER, opened: '2026-10-27T05:00:00Z' }), { now: NOW }).rows;
  assert.equal(rows[0].expired, true);
  assert.deepEqual(channelConflicts(rows, { scope: ['db:app.users'], repo: 'web' }), []);
});
T('RED-PROOF channel: an unreadable row holds the whole repo', () => {
  const rows = parseChannel(`${initialChannelText('web').trimEnd()}\n| broken | x |\n`, { now: NOW }).rows;
  assert.equal(rows[0].malformed, true);
  assert.equal(channelConflicts(rows, { scope: ['anything.ts'], repo: 'web' }).length, 1);
});
T('channel: remove returns the row as the undo; the board flags a router row its ledger no longer holds', () => {
  const t = addRow(addRow(initialChannelText('web'), OTHER), { id: 'dispatch-lane-gone1', builder: 'router', opened: '2026-10-27T22:30:00Z', paths: ['src/y'], tables: [] });
  const r = removeRow(t, OTHER.id);
  assert.equal(r.removed.length, 1);
  const L = renderChannel(parseChannel(t, { now: NOW }).rows, { repo: 'web', where: 'origin/claims:CLAIMS.md', ownIds: new Set(), self: 'router' });
  assert.ok(L.some((l) => /dispatch-lane-gone1.*LEFT OPEN/.test(l)));
});

// ---------------------------------------------------------------- allocator
/** @param {object} [extra] */
const RP = (extra = {}) => ({ repo: 'web', tier: 1, writers: 4, port: null, deploy: 'push', verify: { kind: 'none' }, url: null, traps: [], owner: null, exclusive: ['db/migrations'], exclusiveGroups: new Map([['db/migrations', 'seq'], ['db/held', 'seq']]), channel: { remote: 'origin', branch: 'claims', file: 'CLAIMS.md' }, ...extra });
const POL = (rp = RP()) => ({ repos: new Map([['web', rp]]) });
/** @param {string} file @param {string[]} scope */
const brief = (file, scope) => ({ file, targets: ['web'], scope, how: 'Folder line', runsBeside: null, mtime: new Date(0) });
/** @param {...any} rows */
const chRows = (...rows) => parseChannel(rows.reduce((t, r) => addRow(t, r), initialChannelText('web')), { now: NOW }).rows;

T('RED-PROOF alloc: a lane whose scope meets another builder\'s open claim is QUEUED and the card names it', () => {
  const r = allocate({ briefs: [brief('Web-USERS1-Thing.md', ['src/users.ts'])], policy: POL(), claims: [], date: '2026-10-27', channels: new Map([['web', { rows: chRows(OTHER) }]]) });
  assert.match(r.cards[0].firesAfter ?? '', /other-agent claim "other-20261027-users"/);
  assert.equal(r.cards[0].channelBlock.id, OTHER.id);
});
T('RED-PROOF alloc: a table in Touches meets the same table in another builder\'s claim', () => {
  const r = allocate({ briefs: [brief('Web-USERS2-Thing.md', ['src/z', 'db:app.user_log'])], policy: POL(), claims: [], date: '2026-10-27', channels: new Map([['web', { rows: chRows({ ...OTHER, paths: [] }) }]]) });
  assert.match(r.cards[0].firesAfter ?? '', /db:app\.user_log/);
});
T('alloc: a disjoint lane fires; the router\'s own rows and expired rows block nobody', () => {
  const rows = chRows(OTHER, { id: 'dispatch-lane-z1', builder: 'router', opened: '2026-10-27T22:30:00Z', paths: ['src/z'], tables: [] });
  assert.equal(allocate({ briefs: [brief('Web-Z1-Thing.md', ['src/z'])], policy: POL(), claims: [], date: '2026-10-27', channels: new Map([['web', { rows }]]) }).cards[0].firesAfter, null);
});
T('RED-PROOF alloc: an unreadable channel queues the repo\'s cards, it never reads as empty', () => {
  const r = allocate({ briefs: [brief('Web-Z2-Thing.md', ['src/z'])], policy: POL(), claims: [], date: '2026-10-27', channels: new Map([['web', { error: 'down' }]]) });
  assert.match(r.cards[0].firesAfter ?? '', /could not be read/);
  assert.equal(allocate({ briefs: [brief('Web-Z2-Thing.md', ['src/z'])], policy: POL(RP({ channel: null })), claims: [], date: '2026-10-27' }).cards[0].firesAfter, null);
});
T('RED-PROOF alloc: two lanes in two folders of one exclusive group serialize', () => {
  const r = allocate({ briefs: [brief('Web-MIGA1-A.md', ['db/migrations/1.sql', 'db:app.a']), brief('Web-MIGB1-B.md', ['db/held/2.sql', 'db:app.b'])], policy: POL(RP({ channel: null })), claims: [], date: '2026-10-27' });
  assert.equal(r.cards[0].firesAfter, null);
  assert.match(r.cards[1].firesAfter ?? '', /exclusive:seq/);
});

// ---------------------------------------------------------------- check: a migration names its tables
T('RED-PROOF check: a live brief whose Touches reaches a migrations folder and names no table is an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-channel-check-'));
  try {
    const lanes = path.join(dir, '_handoffs', '_lanes');
    fs.mkdirSync(lanes, { recursive: true });
    for (const f of ['POLICY.md', 'PREFIXES.md', 'CLAIMS.md', 'LANES.md']) fs.copyFileSync(new URL(`../examples/${f}`, import.meta.url), path.join(lanes, f));
    fs.writeFileSync(path.join(dir, '_handoffs', 'Web-MIG1-Add-Users.md'), '# brief\n\nTouches: `db/migrations/0001_users.sql`\n');
    fs.writeFileSync(path.join(dir, '_handoffs', 'Web-MIG2-Add-Orders.md'), '# brief\n\nTouches: `db/migrations/0002_orders.sql`, `db:app.orders`\n');
    fs.writeFileSync(path.join(dir, '_handoffs', 'Web-TBL1-Bad-Table.md'), '# brief\n\nTouches: `src/x.ts`, `db:app.or-ders`\n');
    const { problems } = checkWorkspace(dir);
    const db = problems.filter((p) => /db:/.test(p.message));
    assert.ok(db.some((p) => p.severity === 'error' && /Web-MIG1-Add-Users\.md/.test(p.file)), JSON.stringify(db));
    assert.ok(!db.some((p) => /Web-MIG2-Add-Orders\.md/.test(p.file)), JSON.stringify(db));
    assert.ok(db.some((p) => /Web-TBL1-Bad-Table\.md/.test(p.file) && /db:app\.or-ders/.test(p.message)), JSON.stringify(db));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- git transport, scratch repos
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-channel-git-'));
/** @param {string} dir @param {...string} args */
const g = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const CH = { remote: 'origin', branch: 'claims', file: 'CLAIMS.md' };
function scratch() {
  const remote = path.join(TMP, 'remote.git');
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', remote]);
  const [a, b] = ['a', 'b'].map((n) => {
    const d = path.join(TMP, n);
    execFileSync('git', ['init', '--quiet', '-b', 'main', d]);
    g(d, 'config', 'user.name', 'Test');
    g(d, 'config', 'user.email', 'test@example.invalid');
    g(d, 'remote', 'add', 'origin', remote);
    return d;
  });
  fs.writeFileSync(path.join(a, 'app.txt'), 'x\n');
  g(a, 'add', 'app.txt');
  g(a, 'commit', '--quiet', '-m', 'main');
  g(a, 'push', '--quiet', 'origin', 'main');
  return { remote, a, b };
}
const { remote, a, b } = scratch();
T('git: an unwritten branch reads as MISSING; the first publish creates it beside main, never on it', () => {
  assert.equal(readChannel(a, CH).missing, true);
  const before = g(remote, 'rev-parse', 'main').trim();
  const r = publishClaim(a, CH, { repo: 'web', row: { id: 'dispatch-lane-p1', builder: 'router', opened: new Date().toISOString(), paths: ['src/p'], tables: [] }, initFiles: DEPLOY_OFF_FILES });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(g(remote, 'ls-tree', '--name-only', 'claims').split('\n').filter(Boolean).sort(), ['CLAIMS.md', 'vercel.json']);
  assert.equal(g(remote, 'rev-parse', 'main').trim(), before);
});
T('RED-PROOF git: a publish meeting another builder\'s open row is refused and writes nothing', () => {
  assert.equal(publishClaim(b, CH, { repo: 'web', row: { ...OTHER, opened: new Date().toISOString() } }).ok, true);
  const tip = g(remote, 'rev-parse', 'claims').trim();
  const r = publishClaim(a, CH, { repo: 'web', row: { id: 'dispatch-lane-p2', builder: 'router', opened: new Date().toISOString(), paths: ['src/users.ts'], tables: [] }, ignoreBuilders: ['router'] });
  assert.equal(r.refused, true);
  assert.equal(g(remote, 'rev-parse', 'claims').trim(), tip);
});
T('RED-PROOF git: a push that loses the race is retried on the fresh tip, never forced', () => {
  let raced = false;
  const r = writeChannel(b, {
    ...CH, repo: 'web', message: 'racer',
    transform(text) {
      if (!raced) {
        raced = true;
        assert.equal(publishClaim(a, CH, { repo: 'web', row: { id: 'dispatch-lane-winner', builder: 'router', opened: new Date().toISOString(), paths: ['src/w'], tables: [] } }).ok, true);
      }
      return { text: addRow(text, { id: 'other-racer', builder: 'other-agent', opened: new Date().toISOString(), paths: ['src/r'], tables: [] }) };
    },
  });
  assert.equal(r.ok, true, r.error);
  assert.ok(r.attempts >= 2);
  const ids = parseChannel(g(remote, 'show', 'claims:CLAIMS.md')).rows.map((x) => x.id);
  assert.ok(ids.includes('dispatch-lane-winner') && ids.includes('other-racer'), ids.join(','));
});
T('git: release deletes only its own row and is a no-op the second time and on a missing branch', () => {
  assert.equal(releaseChannelClaim(a, CH, { repo: 'web', id: 'dispatch-lane-p1' }).removed.length, 1);
  assert.equal(releaseChannelClaim(a, CH, { repo: 'web', id: 'dispatch-lane-p1' }).unchanged, true);
  assert.equal(releaseChannelClaim(a, { ...CH, branch: 'never-made' }, { repo: 'web', id: 'x' }).ok, true);
  assert.equal(g(remote, 'branch', '--list', 'never-made').trim(), '');
});

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
try {
  for (const t of tests) {
    try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
console.log(`CHANNEL UNIT ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${tests.filter((t) => /RED-PROOF/.test(t.name)).length} of them are RED-PROOF.`);
if (fails.length) throw new Error(`channel-test.mjs: ${fails.length}/${tests.length} assertion(s) failed — see FAIL lines above.`);
