// survival-test.mjs — the fixture suite for lib/survival.mjs: where a lane's lines stand, by position.
// No filesystem writes, no git, no network. Whether main has a lane's work through real commits is
// done-driver-test.mjs. Every test named RED-PROOF is a way for work to be gone with its lines still in the file.
//
// It throws on failure rather than calling process.exit(), so a runner that imports several of
// these files cannot mask a red with its own later exit call.

import assert from 'node:assert/strict';
import { arrive, both, follow, hunks, isCut, join, linesOf, marksOf, token, turned } from '../src/lib/survival.mjs';

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

/** One letter is one line, so a file is a word. */
const file = (word) => [...word];
/** The lane turns `before` into `after`, and other people make each of `later` in turn. What becomes of its marks. */
const lives = (before, after, ...later) => {
  let [marks, at] = [new Map(marksOf(hunks(file(before), file(after)), file(before)).map((m, i) => [`c ${i}`, m])), file(after)];
  for (const word of later) {
    // The same two versions are always compared in the same direction, as the gate does.
    const to = file(word);
    marks = follow(marks, word < at.join('') ? turned(hunks(to, at)) : hunks(at, to), at, to);
    at = to;
  }
  return [...marks.values()];
};
const stands = (...words) => assert.ok(lives(...words).every((m) => m && !isCut(m)), `${words.join(' > ')}: reads as taken back`);
const gone = (...words) => assert.ok(lives(...words).some(isCut), `${words.join(' > ')}: reads as standing`);
const FN = (name) => [`function ${name}() {`, '  return r;', '}', ''];

T('a mode, a symlink, a binary and an absent path compare as lines do', () => {
  assert.deepEqual(linesOf(''), []);
  assert.deepEqual(linesOf('100644 a', 'x\n'), ['\x00100644', 'x', '']);
  assert.notDeepEqual(linesOf('100755 a', 'x\n'), linesOf('100644 a', 'x\n'));
  assert.deepEqual(linesOf('120000 a', 'x'), ['\x00120000 a']);
  assert.deepEqual(linesOf('100644 a', 'x\0y'), ['\x00100644 a']);
  assert.deepEqual(linesOf('100644 a', 'x\r\ny'), ['\x00100644', 'x\r', 'y\r'], 'a last line with no newline');
});

T('a difference says which function a brace belongs to, and is its own opposite the other way round', () => {
  const [a, b, c] = [FN('a'), FN('b'), FN('c')];
  assert.deepEqual(hunks([...a, ...c], [...a, ...b, ...c]), [[4, 4, 4, 8]]);
  assert.deepEqual(hunks([...a, ...b, ...c], [...a, ...c]), [[4, 8, 4, 4]]);
  assert.deepEqual(turned([[4, 4, 4, 8]]), [[4, 8, 4, 4]]);
  assert.deepEqual(hunks(a, a), []);
  assert.deepEqual(hunks(file('xxyxx'), file('xxzxx')), [[2, 3, 2, 3]]);
});

T('two changes together are what a merge gives, or nothing when they meet', () => {
  const join2 = (base, one, two) => both(file(base), file(one), hunks(file(base), file(one)), file(two), hunks(file(base), file(two)))?.join('') ?? null;
  assert.equal(join2('abcdef', 'aBcdef', 'abcdEf'), 'aBcdEf');
  assert.equal(join2('abcdef', 'aBcdef', 'abCdef'), 'aBCdef', 'one line right after the other');
  assert.equal(join2('abcdef', 'aBcdef', 'aBcdef'), 'aBcdef', 'the same change twice');
  assert.equal(join2('abcdef', 'aBcdef', 'aXcdef'), null, 'one line, changed in two ways');
  assert.equal(join2('abcdef', 'abXcdef', 'abYcdef'), null, 'two lines at one place, in no known order');
});

T('RED-PROOF a changed line stands until somebody changes it, whatever becomes of its twins', () => {
  stands('abcabc', 'aXcabc', 'aXcab', 'zaXcab', 'aXc', 'yXc', 'yXzc', 'yzXzc');
  gone('abcabc', 'aXcabc', 'aYcabc');
  gone('abcabc', 'aXcabc', 'abcabc');
  gone('abcabc', 'aXcabc', 'abcaXc');
  gone('abcabc', 'aXcabc', 'accabc');
});

T('RED-PROOF a line taken out stays out of its own gap, whatever stands elsewhere', () => {
  stands('abcdefg', 'abdefg', 'abdefgc', 'cabdefgc', 'abdXefg');
  stands('abcdefg', 'abdefg', 'abXdefg');
  gone('abcdefg', 'abdefg', 'abcdefg');
  gone('abcdefg', 'abdefg', 'XabdYefg', 'XabcdYefg');
  gone('abcdefg', 'abfg', 'abdfg');
  gone('abcdefg', 'abdefg', 'abXdefg', 'abXcdefg');
  gone('abcdefg', 'abdefg', 'abXcYdefg');
  // The old line in what a neighbour puts beside the lane's new one is the neighbour's.
  stands('abcdef', 'abXdef', 'abXYcZdef');
  stands('abcdef', 'abXdef', 'abYXdef', 'abcYXdef');
});

T('a take-back that is undone exactly gives the work back, and nothing less does', () => {
  stands('abcdef', 'aXcdef', 'abcdef', 'abcdeF', 'aXcdeF');
  stands('abcdef', 'acdef', 'abcdef', 'acdef');
  stands('abcdefg', 'abdefg', 'abXcYdefg', 'abdefg');
  stands('abcdef', 'aXYcdef', 'aXcdef', 'aXYcdef');
  gone('abcdef', 'aXcdef', 'abcdef', 'aZcdef');
  gone('abcdef', 'aXcdef', 'acdef', 'aXcdef', 'aXbcdef');
  gone('abcdef', 'aXYcdef', 'acdef', 'aXcdef');
  gone('abcdef', 'aXcdef', 'abcdef', 'abcdXef');
});

T('RED-PROOF a deletion that can be read in more than one way is read where it leaves the work alone, unless it is the work', () => {
  const [a, b, c, n] = [FN('a'), FN('b'), FN('c'), FN('n')];
  const run = (before, after, later) => [...follow(new Map(marksOf(hunks(before, after), before).map((m, i) => [`${i}`, m])), hunks(after, later), after, later).values()];
  assert.ok(!run([...a, ...b, ...c], [...a, ...n, ...b, ...c], [...a, ...n, ...c]).some(isCut), 'the function right below went');
  assert.ok(run([...a, ...b], [...a, ...n, ...b], [...a, ...b]).some(isCut), 'the function itself went');
  gone('axb', 'axxb', 'axb');
  gone('axb', 'axxxb', 'axxb');
  const lane = [[...a, ...b, ...c], [...a, ...c]];
  assert.ok(run(...lane, [...b, ...c]).some(isCut), 'the one above went, and the one the lane took out is back');
  assert.ok(!isCut(follow(new Map([['c 0', marksOf(hunks(...lane), lane[0])[0]]]), hunks(lane[1], [...b, ...c]), lane[1], [...b, ...c], true).get('c 0')), 'but the lane itself may do that');
  assert.ok(!run(...lane, [...n, ...c]).some(isCut), 'the one above is another one now');
  gone('pxqxr', 'pxr', 'qxr');
  gone('rxqxp', 'rxp', 'rxq');
  const two = [[...a, ...b, ...n, ...c], [...a, ...c]];
  assert.ok(run(...two, [...FN('x'), ...b, ...c]).some(isCut), 'one of the two the lane took out is back');
  assert.ok(!run(...two, [...a, ...FN('x'), ...c]).some(isCut), 'another one like them');
  assert.ok(!run(['x(', '}', 'b', 'c'], ['x(', '}', 'c'], ['x(', '  b', '}', 'c']).some(isCut), 'not the same line');
  assert.ok(!run(['a', 'b(', '}', 'c'], ['a', 'c'], ['a', 'n(', '}', 'c']).some(isCut), 'a brace is anybody\'s');
  assert.ok(!run(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'd'], ['a', 'x', 'c', 'b', 'd']).some(isCut), 'the lane changed it, and somebody wrote the old one elsewhere');
  assert.ok(!run(['a', 'b', 'e', 'c', 'd'], ['a', 'x', 'c', 'd'], ['a', 'x', 'c', 'b', 'd']).some(isCut), 'and one of two');
  assert.ok(run(['a', 'b', '}', 'c', '}'], ['a', 'c', '}'], ['a', '}', 'c', '}']).some(isCut), 'a part of it, right there');
  assert.ok(!run([...a, ...a, ...c], [...a, ...c], [...a, ...n]).some(isCut), 'the same one was always there');
});

T('a file that is gone holds nobody\'s work, and one that is back undoes its deletion', () => {
  gone('abc', 'aXc', '');
  gone('abc', 'ac', '');
  gone('abc', '', 'xyz');
  stands('', 'abc', 'abcd');
  // Taken out of the file by the lane, back, and gone again: a file is known by its mode, which is its first line.
  const [there, less] = [linesOf('100644 a', 'x\ny'), linesOf('100644 a', 'x')];
  const through = (mark, ...versions) => versions.slice(1).reduce((m, v, i) => follow(new Map([['c 0', m]]), hunks(versions[i], v), versions[i], v).get('c 0'), mark);
  assert.ok(!isCut(through(marksOf(hunks(there, []), there)[0], [], there, [])), 'the file');
  assert.ok(isCut(through(marksOf(hunks(there, less), there)[0], less, [])), 'a line of the file');
});

T('what the lane changes again is not a take-back, and a cut goes away where the lane writes again', () => {
  const [one, two, three] = [file('abcdef'), file('aXYdef'), file('aXZdef')];
  const marks = new Map([['c 0', marksOf(hunks(one, two), one)[0]]]);
  assert.deepEqual(follow(marks, hunks(two, three), two, three, true).get('c 0')?.at, [1], 'the line it left alone is still its own');
  assert.equal(follow(marks, hunks(two, one), two, one, true).get('c 0'), null, 'nothing of it is left');
  const taken = follow(marks, hunks(two, one), two, one);
  assert.ok(isCut(taken.get('c 0')));
  assert.ok(!isCut(follow(taken, hunks(one, three), one, three, true).get('c 0')), 'written over');
  assert.ok(isCut(follow(taken, hunks(one, file('abcdeF')), one, file('abcdeF'), true).get('c 0')), 'written somewhere else');
});

T('RED-PROOF a merge brings what the lane has, and not what main had already taken back', () => {
  const [base, lane, both2] = [file('abcdef'), file('aXcdef'), file('aXcdeF')];
  const marks = new Map([['c 0', marksOf(hunks(base, lane), base)[0]]]);
  const side = (marks, from, to) => ({ marks, hs: hunks(from, to), lines: from });
  assert.deepEqual(arrive(side(new Map(), file('abcdeF'), both2), side(marks, lane, both2), both2).get('c 0')?.at, [1]);
  const taken = follow(marks, hunks(lane, base), lane, base);
  assert.ok(isCut(arrive(side(taken, base, file('abcdeF')), side(marks, file('aXcdeF'), file('abcdeF')), file('abcdeF')).get('c 0')), 'the merge left it out');
  assert.ok(!isCut(arrive(side(taken, base, lane), side(marks, lane, lane), lane).get('c 0')), 'the merge put it back');
  // Two merges for one line: somebody took it out on the way here, after main had it.
  const [now, less] = [file('zaXcdef'), file('zacdef')];
  const cut = arrive(side(marks, lane, less), side(follow(marks, hunks(lane, less), lane, less), less, less), less).get('c 0');
  assert.ok(isCut(cut), 'taken out on the way');
  assert.ok(!isCut(arrive(side(marks, lane, now), side(taken, base, now), now).get('c 0')), 'main got it back in the meantime');
  // The lane's own pull: what git took out is lost, what a person left out in the lane is the lane's choice.
  const pulled = (byHand) => join(side(marks, lane, base), side(new Map(), base, base), base, () => byHand).get('c 0');
  assert.ok(isCut(pulled(false)));
  assert.equal(pulled(true), null);
  assert.ok(isCut(token(true)) && !isCut(token()));
});

// ---------------------------------------------------------------- run

let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
console.log(`SURVIVAL UNIT ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
if (fails.length) throw new Error(`survival-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
