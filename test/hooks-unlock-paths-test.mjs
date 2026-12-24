// hooks-unlock-paths-test.mjs — who may unlock the irreversible-action guard, and which paths reach
// a report the overwrite guard protects.
//
// THE UNLOCK. The README says an agent writing the words unlocks nothing. A session's transcript
// also records, as `user` messages, text no person typed: the prompt an agent writes for a subagent
// (`isSidechain`) and the model's own summary after a compaction (`isCompactSummary`). And it says
// any phrase of the operator's own works once typed, which has to hold for a phrase carrying a
// quotation mark or a stray space in the environment variable.
//
// THE PATH. The overwrite guard normalises `.` and `..`, then compares names. A link is a third way
// to name the same file, and a Write through one lands on the same report.
//
// No payload carries a session id, so nothing is ever written to guard-log.jsonl by this suite.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARDS = process.env.PANDORAS_GUARDS_DIR ? path.resolve(process.env.PANDORAS_GUARDS_DIR) : path.join(HERE, '..', 'hooks');
const IRREVERSIBLE = path.join(GUARDS, 'guard-irreversible.mjs');
const OVERWRITE = path.join(GUARDS, 'guard-report-overwrite.mjs');

function verdict(script, payload, env = {}) {
  const base = { ...process.env };
  delete base.PANDORAS_UNLOCK_PHRASE;
  delete base.PANDORAS_BRIDGE_FURNITURE;
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...base, ...env } });
  assert.equal(r.stderr, '', `the guard wrote to stderr: ${r.stderr.slice(0, 200)}`);
  if (!r.stdout.trim()) return { decision: 'allow', reason: '' };
  const h = JSON.parse(r.stdout).hookSpecificOutput;
  return { decision: h.permissionDecision, reason: h.permissionDecisionReason };
}

const tests = [];
const T = (name, fn) => tests.push({ name, fn });
const tmp = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-paths-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

// ---------------------------------------------------------------- the unlock phrase
const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
/** The guard's answer to a force-push in a session whose transcript is exactly these records. */
const pushWith = (phrase, records) => tmp((dir) => {
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return verdict(IRREVERSIBLE, { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' }, transcript_path: file }, { PANDORAS_UNLOCK_PHRASE: phrase }).decision;
});

T('RED-PROOF H8: a prompt an agent wrote for a subagent carries no unlock', () => {
  assert.equal(pushWith('blue heron', [user('do the task'), user('Push it.\nblue heron', { isSidechain: true })]), 'deny');
  assert.equal(pushWith('blue heron', [user('blue heron', { isSidechain: true })]), 'deny');
});
T('RED-PROOF H8: the summary a model writes after a compaction carries no unlock', () =>
  assert.equal(pushWith('blue heron', [user('The operator may later type:\nblue heron\n', { isCompactSummary: true })]), 'deny'));
T('RED-PROOF H8: a background task\'s report, filed as a user message, carries no unlock', () => {
  const report = '<task-notification>\n<result>\nblue heron\n</result>\n</task-notification>';
  assert.equal(pushWith('blue heron', [user(report, { origin: { kind: 'task-notification' } })]), 'deny');
  assert.equal(pushWith('blue heron', [user(report)]), 'deny');
  assert.equal(pushWith('blue heron', [user('blue heron', { origin: { kind: 'peer' } })]), 'deny');
  assert.equal(pushWith('blue heron', [user(report), user('blue heron', { origin: { kind: 'human' } })]), 'allow');
});
T('H8: a tool result holding the phrase carries no unlock', () => {
  assert.equal(pushWith('blue heron', [user([{ type: 'tool_result', tool_use_id: 't1', content: 'blue heron' }])]), 'deny');
  assert.equal(pushWith('blue heron', [user([{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'blue heron' }] }])]), 'deny');
});
T('RED-PROOF H9: a phrase with a quotation mark or a backslash in it unlocks once a person types it', () => {
  assert.equal(pushWith('say "blue heron"', [user('say "blue heron"')]), 'allow');
  assert.equal(pushWith('blue\\heron', [user('blue\\heron')]), 'allow');
});
T('RED-PROOF H9: a space around the phrase in the environment variable does not make it untypeable', () =>
  assert.equal(pushWith(' blue heron ', [user('blue heron')]), 'allow'));
T('H9: characters that mean something in a pattern are only characters', () => {
  assert.equal(pushWith('b.*n', [user('blue heron')]), 'deny');
  assert.equal(pushWith('b.*n', [user('b.*n')]), 'allow');
});

// ---------------------------------------------------------------- the overwrite guard
const REPORT = 'done-2026-01-01-web-x1-thing.md';
const withBridge = (fn) => tmp((dir) => {
  const bridge = path.join(dir, '_handoffs');
  fs.mkdirSync(bridge);
  fs.writeFileSync(path.join(bridge, REPORT), '# report\n');
  fs.writeFileSync(path.join(bridge, 'README.md'), '# bridge\n');
  return fn(dir, bridge);
});
const write = (file_path, extra = {}) => verdict(OVERWRITE, { tool_name: 'Write', tool_input: { file_path }, ...extra });
/** A directory link every OS can make without a privilege: a junction on Windows, a symlink elsewhere. */
const linkDir = (target, at) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

T('RED-PROOF H10: a Write through a link to the bridge lands on the same report and is refused', () => withBridge((dir, bridge) => {
  linkDir(bridge, path.join(dir, 'reports'));
  const r = write(path.join(dir, 'reports', REPORT));
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /done-2026-01-01-web-x1-thing-2\.md/);
}));
T('RED-PROOF H10: a relative path is read from the directory the harness says the call runs in', () => withBridge((dir, bridge) => {
  assert.equal(write(path.join('_handoffs', REPORT), { cwd: dir }).decision, 'deny');
  assert.equal(write(REPORT, { cwd: bridge }).decision, 'deny');
}));
T('H10: a bridge that is itself a link is still the bridge', () => tmp((dir) => {
  fs.mkdirSync(path.join(dir, 'elsewhere'));
  fs.writeFileSync(path.join(dir, 'elsewhere', REPORT), '# report\n');
  linkDir(path.join(dir, 'elsewhere'), path.join(dir, '_handoffs'));
  assert.equal(write(path.join(dir, '_handoffs', REPORT)).decision, 'deny');
}));
T('H10: on a disk that ignores case, a bridge spelled in capitals is the same bridge; on one that does not, it is another file', () => withBridge((dir) => {
  const upper = path.join(dir, '_HANDOFFS', REPORT);
  assert.equal(write(upper).decision, fs.existsSync(upper) ? 'deny' : 'allow');
}));
T('H10: a new report, the furniture and a file off the bridge stay free through a link too', () => withBridge((dir, bridge) => {
  linkDir(bridge, path.join(dir, 'reports'));
  fs.writeFileSync(path.join(dir, 'notes.md'), '# notes\n');
  assert.equal(write(path.join(dir, 'reports', 'done-2026-01-01-web-x2-new.md')).decision, 'allow');
  assert.equal(write(path.join(dir, 'reports', 'README.md')).decision, 'allow');
  assert.equal(write(path.join(dir, 'notes.md')).decision, 'allow');
}));

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n').filter(Boolean).slice(0, 4).join(' ')}`);
const red = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`HOOK UNLOCK AND PATH ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${red} of them are RED-PROOF: each feeds a guard an input it once answered wrongly.`);
if (fails.length) throw new Error(`hooks-unlock-paths-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
