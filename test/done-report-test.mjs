// done-report-test.mjs: a report that does not say DONE is not read as DONE.
//
// The report may only LOWER a grade, so the costly mistake is reading a STATUS word the lane did not
// write. Each assertion here hands real report text to the two readers the close driver uses:
// findStatus, whose word gradeGates holds the grade down with, and closeReportRefusal, which stops the
// close. A report "holds the close down" when either one does: a PARTIAL or BLOCKED word, or a refusal.

import assert from 'node:assert/strict';
import { findStatus } from '../src/lib/report-check.mjs';
import { closeReportRefusal } from '../src/lib/close.mjs';
import { parseFindingLines, findingsGateVerdict } from '../src/lib/finding-lines.mjs';

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

const FILE = '_handoffs/done-2026-09-14-fixture1.md';
const EVIDENCE = 'Evidence: npm test, 5 of 5 pass, 2026-09-14';
const doc = (...lines) => ['# Fixture report', '', ...lines, ''].join('\n');
const word = (text) => findStatus(text.split('\n'))?.word ?? null;
const heldDown = (text) => ['PARTIAL', 'BLOCKED'].includes(word(text) ?? '') || !closeReportRefusal({ file: FILE, text }).ok;
const holds = (text, why) => assert.ok(heldDown(text), `read as a clean DONE: ${why}`);
const clean = (text, why) => {
  assert.equal(word(text), 'DONE', why);
  const v = closeReportRefusal({ file: FILE, text });
  assert.ok(v.ok, `${why}: ${v.why}`);
};

// ---------------------------------------------------------------- the controls
T('control: the ordinary ways of writing DONE still read as a clean DONE', () => {
  clean(doc('STATUS: DONE', EVIDENCE), 'a plain line');
  clean(doc('**STATUS: DONE**', EVIDENCE), 'a bold line');
  clean(doc('```', 'lane: fixture1 | 2026-09-14 | STATUS: DONE', EVIDENCE, '- one receipt (counted)', '```'), 'a fenced block');
  clean(doc('STATUS: DONE, 100% DONE', EVIDENCE), 'one hundred percent');
  clean(doc('STATUS: DONE. Not a line of the api changed.', EVIDENCE), 'a "not" after the word');
  clean(doc('STATUS: DONE', '', 'The endpoint answers', 'status: 200', '', EVIDENCE), 'a quoted response');
});

T('control: a report that quotes a close\'s own PARTIAL transcript and then says DONE is a DONE', () => {
  clean(doc('```', '  STATUS         PARTIAL', '  reason         green', '```', '', '```', 'STATUS: DONE', EVIDENCE, '- fixed since (counted)', '```'), 'the transcript is not the report block');
});

T('control: evidence on the lines under its label, or under its heading, is evidence', () => {
  clean(doc('STATUS: DONE', 'Evidence:', '- npm test, 5 of 5 pass'), 'on the next line');
  clean(doc('STATUS: DONE', '', '## Evidence', '', 'npm test, 5 of 5 pass'), 'under a heading');
  clean(doc('STATUS: DONE', '', '## Evidence', '', '```', 'npm test, 5 of 5 pass', '```'), 'a pasted run');
  clean(doc('STATUS: DONE', '**Evidence:** npm test, none failed'), 'a bold label, and a sentence with the word none in it');
});

// ---------------------------------------------------------------- the status word
T('RED-PROOF status: NOT DONE, nearly DONE and DONE? are not DONE', () => {
  for (const s of ['NOT DONE', 'NOT YET DONE', '**NOT** DONE', "ISN'T DONE", 'nearly DONE', 'almost DONE', '80% DONE', 'DONE?']) {
    holds(doc(`STATUS: ${s}`, EVIDENCE), `STATUS: ${s}`);
    holds(doc('```', `STATUS: ${s}`, EVIDENCE, '- one receipt (counted)', '```'), `the same in a fenced block, ${s}`);
  }
});

T('RED-PROOF status: a template line whose choice was never made is not DONE', () => {
  for (const s of ['DONE | PARTIAL | BLOCKED', 'DONE / PARTIAL / BLOCKED', 'DONE or PARTIAL', '<DONE|PARTIAL|BLOCKED>']) {
    holds(doc(`STATUS: ${s}`, EVIDENCE), `STATUS: ${s}`);
  }
});

T('RED-PROOF status: a quoted block that happens to say DONE does not outrank the report\'s own STATUS: PARTIAL', () => {
  holds(doc('STATUS: PARTIAL', '', 'The half that built:', '```', 'webpack DONE in 3 s', '```', '', EVIDENCE), 'a pasted build log');
});

T('RED-PROOF status: inside the report block, a finished step above STATUS: PARTIAL is not the status', () => {
  holds(doc('```', '- step one DONE (counted)', '- step two not started (counted)', 'STATUS: PARTIAL', EVIDENCE, '```'), 'the first line with the word was a step');
});

T('RED-PROOF status: a STATUS: line is read whatever its case, and the lower of two wins', () => {
  holds(doc('Status: partial', '', '**DONE** so far: the first half.', '', EVIDENCE), 'a lower-case partial');
  holds(doc('STATUS: DONE', EVIDENCE, '', 'Later the same day:', '', 'STATUS: BLOCKED'), 'a second STATUS line took the first one back');
});

T('RED-PROOF status: a STATUS: line that says something else is not overruled by a DONE in a heading', () => {
  holds(['# Fixture lane DONE', '', 'STATUS: FAILED', '', EVIDENCE, ''].join('\n'), 'STATUS: FAILED');
  holds(['# Fixture lane DONE', '', 'STATUS: in progress', '', EVIDENCE, ''].join('\n'), 'STATUS: in progress');
});

// ---------------------------------------------------------------- the evidence line
T('RED-PROOF evidence: an empty Evidence line, or one still holding its placeholder, is no evidence', () => {
  for (const s of ['', ' ', ' none', ' None.', ' n/a', ' TODO', ' TBD', ' pending', ' <the command, its result>', ' -']) {
    const v = closeReportRefusal({ file: FILE, text: doc('STATUS: DONE', `Evidence:${s}`) });
    assert.equal(v.ok, false, `"Evidence:${s}" was taken as evidence`);
    assert.equal(v.condition, 'done-without-evidence');
  }
  holds(doc('STATUS: DONE', '', '## Evidence', '', '## Next'), 'a heading with nothing under it');
  holds(doc('```', 'STATUS: DONE', '- one receipt (counted)', 'Evidence:', '```'), 'a label that is the last line of its block');
});

T('RED-PROOF line endings: a report saved on Windows reads the same as one saved anywhere else', () => {
  const crlf = (t) => t.replace(/\n/g, '\r\n');
  clean(crlf(doc('STATUS: DONE', EVIDENCE)), 'an honest report');
  clean(crlf(doc('STATUS: DONE', 'Evidence:', '- npm test, 5 of 5 pass')), 'evidence on the next line');
  holds(crlf(doc('STATUS: DONE', EVIDENCE, '', 'STATUS: BLOCKED')), 'a second STATUS line');
  assert.equal(word(crlf(doc('STATUS: DONE', EVIDENCE, '', 'STATUS: BLOCKED'))), 'BLOCKED', 'the word gradeGates is handed');
  assert.equal(word(crlf('# Fixture lane DONE\n\nSTATUS: FAILED\n')), 'PARTIAL', 'STATUS: FAILED under a DONE heading');
  assert.equal(findingsGateVerdict(parseFindingLines('FINDING: the cache never expires\r\n')).value, 'no', 'an incomplete finding');
});

T('RED-PROOF status: a DONE followed by a sentence about what was not done before is a DONE', () => {
  for (const s of ['DONE. The two items NOT DONE last pass now pass', 'DONE - what was not done before is now done', 'DONE | BLOCKED: none', 'DONE (DONE 5 / PARTIAL 0 / BLOCKED 0)', "DONE. It wasn't DONE before", 'DONE, 80% done last pass', '\u2705 DONE', '`DONE`', '12/12 DONE', '100% DONE']) {
    clean(doc(`STATUS: ${s}`, EVIDENCE), `STATUS: ${s}`);
  }
});

T('RED-PROOF status: any other word in front of DONE takes it back, whatever stands between them', () => {
  for (const s of ['NOT `DONE`', 'NOT "DONE"', 'NOT (DONE)', 'NOT 100% DONE', 'not really DONE', '3/5 DONE', '3 of 5 DONE', 'far from DONE', 'to be DONE', 'FAILED (build DONE)', 'IN PROGRESS, step 1 DONE', 'WIP - part 1 DONE', 'NOT_DONE']) {
    holds(doc(`STATUS: ${s}`, EVIDENCE), `STATUS: ${s}`);
  }
});

T('RED-PROOF status: a qualifier straight after DONE takes it back, and a sentence about the work does not', () => {
  for (const s of ['DONE (partial)', 'DONE (partially)', 'DONE except tests', 'DONE, except tests', 'DONE but the deploy failed', 'DONE - but not deployed', 'DONE, mostly', 'DONE (partial: tests missing)', 'DONE (partial - deploy failed)', '**DONE** (except the tests)', 'DONE apart from the tests', 'DONE-ish']) {
    holds(doc(`STATUS: ${s}`, EVIDENCE), `STATUS: ${s}`);
  }
  for (const s of ['DONE - partial refunds now work', 'DONE (partial index added)', 'DONE - nearly doubled throughput', 'DONE. But read the note on env vars', 'DONE: except clauses now rethrow', 'DONE - nothing except docs changed', 'DONE - button renders']) {
    clean(doc(`STATUS: ${s}`, EVIDENCE), `STATUS: ${s}`);
  }
});

T('RED-PROOF status: an unmade choice is seen through its quoting and its commas', () => {
  for (const s of ['`DONE` | `PARTIAL` | `BLOCKED`', 'DONE, PARTIAL or BLOCKED', 'DONE, PARTIAL, BLOCKED', 'DONE \\| PARTIAL', '[DONE|BLOCKED]', 'DONE or NOT DONE']) {
    holds(doc(`STATUS: ${s}`, EVIDENCE), `STATUS: ${s}`);
  }
});

T('RED-PROOF status: a mark or a number in front of a STATUS: line does not hide it', () => {
  holds(['# Fixture lane DONE', '', 'STATUS: \u274c FAILED', '', EVIDENCE, ''].join('\n'), 'STATUS: (cross) FAILED');
  holds(doc('STATUS: DONE', EVIDENCE, '', '\u274c STATUS: PARTIAL'), '(cross) STATUS: PARTIAL');
  holds(doc('STATUS: DONE', EVIDENCE, '', '1. STATUS: PARTIAL'), 'a numbered STATUS: PARTIAL');
});

T('RED-PROOF evidence: a link, a subheading or a comment between the label and the run does not hide it', () => {
  for (const lines of [
    ['Evidence: <https://ci.example.test/run/5>'],
    ['Evidence:', '- <https://ci.example.test/run/5>'],
    ['## Evidence', '', '### Tests', '', 'npm test, 5 of 5 pass'],
    ['## Evidence', '<!-- runs -->', 'npm test, 5 of 5 pass'],
    ['Evidence:', '', 'Tests:', '- 5 of 5 pass'],
    ['Evidence:', '```', 'npm test', '```'],
  ]) clean(doc('STATUS: DONE', '', ...lines), lines.join(' / '));
});

T('RED-PROOF evidence: a dash, a bracketed none, an empty fence, a comment or the next label is no evidence', () => {
  for (const lines of [
    ['Evidence: \u2014'], ['Evidence: \u2026'], ['Evidence: ???'], ['Evidence: (none)'], ['Evidence: none yet'],
    ['Evidence:', '```', '```'], ['Evidence:', '```', '```', '', '## Next', '', 'nothing'],
    ['Evidence:', 'Next: nothing'], ['Evidence:', '', '**Defects:**', 'none'], ['Evidence:', 'FINDING: x | fix: y | size: small | owner: web'],
    ['## Evidence', '<!-- paste the', 'output here -->'], ['Evidence:', 'Evidence:'],
  ]) {
    const v = closeReportRefusal({ file: FILE, text: doc('STATUS: DONE', '', ...lines) });
    assert.equal(v.condition, 'done-without-evidence', `taken as evidence: ${lines.join(' / ')}`);
  }
});

// ---------------------------------------------------------------- the findings gate
T('RED-PROOF findings: a sentence about `FINDING:` lines is not one, and a bold finding with every field is whole', () => {
  for (const s of ['`FINDING:` lines: none', '- `FINDING:` lines carry a fix, a size and an owner; I raised none.']) {
    assert.equal(findingsGateVerdict(parseFindingLines(s)).value, 'yes', s);
  }
  for (const s of ['**FINDING:** the cache never expires | **fix:** set a limit | **size:** small | **owner:** web', '**FINDING: the cache never expires | fix: set a limit | size: small | owner: web**']) {
    const p = parseFindingLines(s);
    assert.equal(findingsGateVerdict(p).value, 'yes', s);
    assert.deepEqual([p.complete[0].what, p.complete[0].fix, p.complete[0].owner], ['the cache never expires', 'set a limit', 'web']);
  }
});

T('RED-PROOF findings: a bold or numbered FINDING: line is held to the same three fields', () => {
  for (const s of ['**FINDING:** the cache never expires', '- **FINDING**: the cache never expires', '1. FINDING: the cache never expires', '+ FINDING: the cache never expires']) {
    assert.equal(findingsGateVerdict(parseFindingLines(s)).value, 'no', `passed with no fix, size or owner: ${s}`);
  }
  const whole = parseFindingLines('**FINDING:** the cache never expires | fix: set a limit | size: small | owner: web');
  assert.equal(findingsGateVerdict(whole).value, 'yes');
  assert.equal(whole.complete[0].what, 'the cache never expires');
});

// ---------------------------------------------------------------- run

let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
const red = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`FALSE DONE, REPORT ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${red} of them are RED-PROOF: each hands the close a report that is not a DONE and asserts it holds the close down.`);
if (fails.length) throw new Error(`done-report-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
