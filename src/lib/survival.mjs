// @ts-check
// survival.mjs — where the lines a lane wrote stand, followed by position from one version of a file to the next.
//
// Code repeats itself: `}`, a blank line and `return r;` belong to every function, so that a file has a line says
// nothing of whose it is. A mark is a place: the lines a commit wrote, or the gap it left where it took lines out.
// Each later version moves the mark by the difference between the two versions, and a version that changes one of
// its lines, or puts what was taken out back into its gap, cuts it. A cut mends when a later version undoes exactly
// that. In one case alone a line is looked for in the whole file: one the lane took out, when that left no other
// like it. Nothing here reads git or the disk.

/**
 * One version of a path as lines. The mode is a line, so a mode change is work like any other. What does not
 * go by lines, a symlink, a submodule or a binary, is one line that is equal only to itself. An absent path has none.
 * @param {string} version `<mode> <object id>`, or '' when the path is not there
 * @param {string} [text] the bytes of a regular file
 */
export function linesOf(version, text = '') {
  if (!version) return [];
  if (!version.startsWith('100') || text.includes('\0')) return [`\0${version}`];
  const lines = text ? text.split('\n') : [];
  // A last line with no newline is the same line when somebody adds one below it, carriage return and all.
  const last = lines.length - 1;
  if (last > 0 && lines[last] && lines[last - 1].endsWith('\r') && !lines[last].endsWith('\r')) lines[last] += '\r';
  return [`\0${version.slice(0, 6)}`, ...lines];
}

export const same = (a, b) => a === b || (a.length === b.length && a.every((l, i) => l === b[i]));

// Past this many changed lines two versions are lined up at their ends alone, which can only read work as lost.
const MOST = 4000;

/**
 * For each line of `a`, the line of `b` it is, or -1. The lines each has once, in the order both have them,
 * are lined up first: they say which function a `}` belongs to. What is between two of them follows.
 */
function align(a, b) {
  const to = new Array(a.length).fill(-1);
  const once = (lines) => { const at = new Map(); lines.forEach((l, i) => at.set(l, at.has(l) ? -1 : i)); return at; };
  const [inA, inB] = [once(a), once(b)];
  const ends = []; // of the longest run found so far of each length, its last line
  const prior = new Map();
  for (const [l, i] of inA) {
    const j = i < 0 ? -1 : inB.get(l) ?? -1;
    if (j < 0) continue;
    let [low, high] = [0, ends.length];
    while (low < high) { const half = (low + high) >> 1; if (ends[half][1] < j) low = half + 1; else high = half; }
    ends[low] = [i, j];
    prior.set(i, low ? ends[low - 1] : null);
  }
  const fixed = [];
  for (let at = ends.at(-1); at; at = prior.get(at[0])) fixed.push(at);
  let [i, j] = [0, 0];
  for (const [x, y] of [...fixed.reverse(), [a.length, b.length]]) {
    fill(a, b, to, i, j, x, y);
    if (x < a.length) to[x] = y;
    [i, j] = [x + 1, y + 1];
  }
  return to;
}

// How far each step of the search below had come, one after the other: step `d` starts at d * (d + 2).
let steps = new Int32Array(1024);

/** The same for `a` from `i` to `n` and `b` from `j` to `m` alone: a longest common subsequence (Myers). */
function fill(a, b, to, i, j, n, m) {
  for (; i < n && j < m && a[i] === b[j]; i++, j++) to[i] = j;
  while (n > i && m > j && a[n - 1] === b[m - 1]) to[--n] = --m;
  const [N, M] = [n - i, m - j];
  if (!N || !M) return;
  const most = Math.min(N + M, MOST);
  const v = new Int32Array(2 * most + 3);
  const mid = most + 1;
  for (let d = 0; d <= most; d++) {
    const from = d * (d + 2);
    if (steps.length < from + 2 * d + 3) { const more = new Int32Array(2 * (from + 2 * d + 3)); more.set(steps.subarray(0, from)); steps = more; }
    steps.set(v.subarray(mid - d - 1, mid + d + 2), from);
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[mid + k - 1] < v[mid + k + 1]) ? v[mid + k + 1] : v[mid + k - 1] + 1;
      while (x < N && x - k < M && a[i + x] === b[j + x - k]) x++;
      v[mid + k] = x;
      if (x < N || x - k < M) continue;
      // Reached both ends: walk back through what each step started from.
      for (let [p, e, at] = [x, d, k]; e >= 0; e--) {
        const was = e * (e + 2) + at + e + 1;
        const up = at === -e || (at !== e && steps[was - 1] < steps[was + 1]);
        const from = e ? (up ? steps[was + 1] : steps[was - 1] + 1) : 0;
        while (p > from) { p--; to[i + p] = j + p - at; }
        if (up) at++;
        else { at--; p--; }
      }
      return;
    }
  }
}

/**
 * What changed between two versions, in order: lines `a` to `b` of the first are lines `c` to `d` of the second.
 * @returns {Array<[number, number, number, number]>}
 */
export function hunks(before, after) {
  if (same(before, after)) return [];
  const to = align(before, after);
  const out = /** @type {Array<[number, number, number, number]>} */ ([]);
  for (let [i, j] = [0, 0]; i < before.length || j < after.length;) {
    if (i < before.length && to[i] === j) { i++; j++; continue; }
    const [a, c] = [i, j];
    while (i < before.length && to[i] < 0) i++;
    j = i < before.length ? to[i] : after.length;
    out.push([a, i, c, j]);
  }
  return out;
}

/** The same change the other way round, so that undoing one is always seen as its exact opposite. */
export const turned = (hs) => hs.map(([a, b, c, d]) => [c, d, a, b]);

/**
 * Two changes to one version, both made: what a merge gives, lines right next to each other included, which git
 * leaves to a person. Null when they overlap, or when both put something in at one place and the order is anybody's.
 */
export function both(before, one, oneHunks, two, twoHunks) {
  const all = [...oneHunks.map((h) => ({ h, put: one.slice(h[2], h[3]) })), ...twoHunks.map((h) => ({ h, put: two.slice(h[2], h[3]) }))].sort((x, y) => x.h[0] - y.h[0] || x.h[1] - y.h[1]);
  const out = [];
  let [at, last] = [0, /** @type {any} */ (null)];
  for (const { h: [a, b], put } of all) {
    if (last && last.a === a && last.b === b && same(last.put, put)) continue;
    if (a < at || (last && a === at && a === b && last.b === a && last.a === a)) return null;
    out.push(...before.slice(at, a), ...put);
    [at, last] = [b, { a, b, put }];
  }
  return [...out, ...before.slice(at)];
}

/**
 * A mark. `at` is its lines, `out` the lines it took out, `lo` to `hi` where those stood, and `gap` says that
 * it put nothing in their place. A cut is what became of part of it: `text` stood where `lo` to `hi` is now,
 * the mark's own lines being number `at` of those. `bare`: nothing was put there instead.
 * @typedef {{lo:number, hi:number, text:string[]|null, at:number[], bare:boolean}} Cut
 * `gone`, when it only took lines out: those with a word in them that were nowhere in the file after that, as `plain` has them.
 * `again`: half of those or more are in the file now, wherever it is. `home`: a block that was moved stands there again.
 * @typedef {{at:number[], lo:number, hi:number, out:string[], gap:boolean, gone:string[], again?:boolean, home?:boolean, cuts:Cut[], moot?:boolean}} Mark
 * `moot`: it undid work of the lane's own that main never had, so nobody is owed it, or misses it.
 * A key that maps to null is work the lane itself has written over since.
 * @typedef {Map<string, Mark|null>} Marks
 */

/** The lines with a word in them. Bytes above ASCII are letters too: the text is read one byte to a character. */
export const worded = (lines) => lines.filter((l) => /[\w\x80-\xff]/.test(l));
const sets = new WeakMap();
/** Whether a version has a line, wherever. @param {string[]} text @returns {Set<string>} */
export const linesIn = (text) => { if (!sets.has(text)) sets.set(text, new Set(text)); return sets.get(text); };
/** A line without its indent and without a comma at its end, which only says where in a list it stands. */
const plain = (l) => l.trim().replace(/,$/, '');
const plains = new WeakMap();
const plainIn = (text) => { if (!plains.has(text)) plains.set(text, new Set(text.map(plain))); return plains.get(text); };
/** Half of these lines or more. None is not half of nothing. */
const most = (lines, test) => lines.length > 0 && 2 * lines.filter(test).length >= lines.length;

/** @returns {Mark[]} one mark for each place a change touched */
export const marksOf = (hs, before, after) => hs.map(([a, b, c, d]) => {
  const out = before.slice(a, b);
  // The last entry of a list takes the comma of the one before it along: that is a line taken out as well.
  const took = within(worded(after.slice(c, d)).map(plain), out.map(plain));
  return { at: Array.from({ length: d - c }, (_, i) => c + i), lo: c, hi: d, out, gap: c === d, gone: took ? [...new Set(worded(out).map(plain))].filter((l) => !plainIn(after).has(l)) : [], cuts: [] };
});

/** Whether a change moves text: a line with a word in it goes out in one place and comes in in another. */
const moves = (hs, before, after) => {
  const out = new Set(worded(hs.flatMap(([a, b]) => before.slice(a, b))));
  return hs.some(([, , c, d]) => after.slice(c, d).some((l) => out.has(l)));
};

/** The marks of what the lane changed. A move reads two ways, this one down or that one up, and a later difference may take either. */
export const workOf = (hs, before, after) => {
  const ways = moves(hs, before, after) ? [hs, hunks(before, after), turned(hunks(after, before))] : [hs];
  return ways.flatMap((way) => marksOf(way, before, after));
};

/** Work that is known to be there without a line of its own to follow, or, `missing`, known not to be. @returns {Mark} */
export const token = (missing = false) => ({ at: [], lo: 0, hi: 0, out: [], gap: true, gone: [], cuts: missing ? [{ lo: 0, hi: 0, text: null, at: [], bare: true }] : [] });

/** The mark when the whole version it came with is gone. @returns {Mark} */
export const takenBack = (mark) => ({ ...mark, at: [], cuts: [{ lo: 0, hi: 0, text: [], at: [], bare: false }] });

export const isCut = (mark) => !!mark && (mark.cuts.length > 0 || !!mark.again || !!mark.home);
export const isLive = (mark) => !!mark && !isCut(mark);
/** Whether any of it is there. */
export const stands = (mark) => !!mark && (isLive(mark) || !!mark.at.length);

/** Where a boundary between two lines goes. `high`: which end of a change across it. `grow`: take in what is put right on it. */
function edge(hs, x, high, grow) {
  let by = 0;
  for (const [a, b, c, d] of hs) {
    if (a === x && b === x) return high === grow ? d : c;
    if (b <= x) by = d - b;
    else if (a >= x) break;
    else return high ? d : c;
  }
  return x + by;
}

/** The lines that go through a change, where they are after it, and those it touched, by hunk. */
function through(at, hs) {
  const [kept, hit] = [[], new Map()];
  let [k, by] = [0, 0];
  for (const n of at) {
    for (; k < hs.length && hs[k][1] <= n; k++) by = hs[k][3] - hs[k][1];
    if (k === hs.length || hs[k][0] > n) kept.push(n + by);
    else if (hit.has(hs[k])) hit.get(hs[k]).push(n);
    else hit.set(hs[k], [n]);
  }
  return { kept, hit };
}

/**
 * Whether a commit did all that a clean merge would have done, and somebody's edit elsewhere in the file besides: each
 * change of the merge is one of the commit's own, line for line and with nothing more in it. A line like the lane's
 * inside a larger change can be part of another block that took the place of the one the lane wrote in.
 */
export const does = (merge, merged, all, after) => merge.length > 0 && merge.every(([a, b, c, d]) => all.some(([x, y, z, w]) => x === a && y === b && same(merged.slice(c, d), after.slice(z, w))));

/** `few` in `many`, in order. */
const within = (few, many) => { let i = 0; for (const l of many) if (i < few.length && l === few[i]) i++; return i === few.length; };

/** Whether all of `out` stands in one piece, right beside `lo` to `hi` or in it. */
const stoodAt = (out, text, lo, hi) => {
  for (let at = Math.max(lo - out.length, 0); out.length && at <= hi; at++) if (out.every((l, i) => text[at + i] === l)) return true;
  return false;
};

/**
 * Whether a change puts back what the mark took out, where it stood. Into a gap: what comes in is the old text, or
 * holds all of a longer one, or half of it or more is old lines. Beside the lane's own new lines: all of it is.
 */
function putsBack({ lo, hi, out, gap }, [a, b, c, d], before, after) {
  if (!out.length || c === d) return false;
  if (!before.length) return gap; // the file was gone, and is there again
  if (a > hi || b < lo) return false;
  const put = after.slice(c, d);
  if (!gap) return within(put, out);
  if (same(put, out) || (worded(out).length > 1 && within(out, put))) return true;
  return most(worded(put).length ? worded(put) : put.filter((l) => l.trim()), (l) => out.includes(l));
}

/**
 * Take the marks from one version to the next. `mine`: the lane made the change, so what it touches it has
 * written over; anybody else's change cuts.
 * @param {Marks} marks
 * @param {Array<[number, number, number, number]>} hs what `hunks(before, after)` gave
 * @returns {Marks}
 */
export function follow(marks, hs, before, after, mine = false) {
  if (!hs.length || !marks.size) return marks;
  const moved = moves(hs, before, after);
  const out = new Map([...marks].map(([key, mark]) => [key, mark && step(mark, hs, before, after, mine, moved)]));
  // Where this change cut another mark of the same commit that says enough, and that one can mend.
  const cut = new Set([...out].filter(([key, mark]) => mark && mark.cuts.length > (marks.get(key)?.cuts.length ?? 0)).map(([key]) => key.split(' ')[0]));
  for (const [key, mark] of out) if (mark?.home && !marks.get(key)?.home && cut.has(key.split(' ')[0])) out.set(key, { ...mark, home: false });
  return out;
}

/** @returns {Mark|null} */
function step(mark, hs, before, after, mine, moved) {
  const { kept, hit } = through(mark.at, hs);
  const cuts = [];
  for (const cut of mark.cuts) {
    const { lo, hi, text, at, bare } = cut;
    const undo = text && hs.find(([a, b, c, d]) => (bare ? a === b && a >= lo && a <= hi : a === lo && b === hi) && same(after.slice(c, d), text));
    const next = { ...cut, lo: edge(hs, lo, false, bare), hi: edge(hs, hi, true, bare) };
    // The lane writes over it: over all that somebody put there, or over each line they put back into its gap.
    const over = ([a, b, c, d]) => (bare ? text?.length && a <= hi && b >= lo && within(text, after.slice(c, d)) : (a <= lo && b >= hi)
      || (mark.gap && a < hi && b > lo && !after.slice(next.lo, next.hi).some((l) => mark.out.includes(l))));
    if (undo) kept.push(...at.map((n) => undo[2] + n));
    else if (!mine || !hs.some(over)) cuts.push(next);
  }
  let gap = mark.gap;
  for (const h of hs) {
    const [a, b, c, d] = h;
    const lines = hit.get(h);
    if (!lines && !putsBack(mark, h, before, after)) continue;
    if (mine) gap = gap && !!lines;
    else cuts.push({ lo: c, hi: d, text: before.slice(a, b), at: (lines ?? []).map((n) => n - a), bare: c === d });
  }
  // A file that is gone holds nobody's work, also not a line taken out of it: only that the lane removed it.
  if (!mine && !after.length && !cuts.length && !mark.out[0]?.startsWith('\0')) cuts.push({ lo: 0, hi: 0, text: before, at: [], bare: true });
  if (!kept.length && !gap && !cuts.length) return null;
  // A line that was gone and is back was put in right between the two.
  const [lo, hi] = [edge(hs, mark.lo, false, mark.gap), edge(hs, mark.hi, true, mark.gap)].sort((x, y) => x - y);
  // A block the lane moved is back where it was, also when it was the one beside it that a change moved.
  const home = mine ? !!mark.home && !moved : !!mark.home || (moved && stoodAt(mark.out, after, lo, hi) && !stoodAt(mark.out, before, mark.lo, mark.hi));
  // What the lane writes somewhere itself is not back.
  const gone = mine ? mark.gone.filter((l) => plainIn(before).has(l) || !plainIn(after).has(l)) : mark.gone;
  const again = most(gone, (l) => plainIn(after).has(l));
  return { ...mark, at: kept.sort((x, y) => x - y), lo, hi, gap, gone, again, home, cuts };
}

/**
 * One side's marks before and after a merge with the other. An undo counts for more than nothing once the other
 * side has what it undoes, and it is not there when the merge left the other side's text as it was. A line the lane
 * took out that the other side had from elsewhere before it ever had the lane's work is not back: it was there.
 * @param {Side} side @param {Side} other @param {string[]} after
 */
function carried({ marks, hs, lines }, other, after) {
  const counts = [...marks].some(([key, mark]) => !isLive(mark) && stands(other.marks.get(key)));
  const was = counts ? new Map([...marks].map(([key, mark]) => [key, mark && { ...mark, moot: false }])) : marks;
  // A file the other side does not have and that changed all the same was renamed: the change came from its old name.
  const now = new Map(follow(was, hs, lines, after, !other.lines.length));
  for (const [key, mark] of now) {
    if (mark && !other.marks.has(key) && !was.get(key).again) now.set(key, { ...mark, gone: mark.gone.filter((l) => !plainIn(after).has(l)), again: false });
  }
  if (counts && same(after, other.lines)) for (const [key, mark] of marks) if (mark?.moot && isLive(now.get(key))) now.set(key, token(true));
  return { was, now };
}

/**
 * The marks after a merge that brought the lane's work to somebody else's line, or a squash or a cherry-pick of
 * it. `main` and `lane` are the two sides. What the merge changed on main's side is the lane's doing.
 * @typedef {{marks: Marks, hs: Array<[number, number, number, number]>, lines: string[]}} Side
 * @param {Side} main @param {Side} lane @param {string[]} after @returns {Marks}
 */
export function arrive(main, lane, after) {
  const out = new Map(follow(main.marks, main.hs, main.lines, after, true));
  const { was: marks, now: over } = carried(lane, main, after);
  const none = same(after, main.lines);
  for (const [key, was] of marks) {
    const here = main.marks.get(key);
    let there = over.get(key) ?? null;
    // Taking it back puts back what main had there, which need not be what the lane had.
    const h = there?.gap && main.hs.find(([a, b, c, d]) => c === d && a < b && c === there?.lo);
    if (there && h) there = { ...there, out: main.lines.slice(h[0], h[1]) };
    if (was === null) out.set(key, null);
    else if (none && isCut(here)) continue; // a merge that changed nothing on main brought nothing back
    // What somebody took out of it on the way here is gone from main as well.
    else if (isCut(was) && isLive(here)) out.set(key, follow(new Map([[key, here]]), main.hs, main.lines, after).get(key) ?? null);
    else if (!out.has(key) || (isLive(there) && !isLive(out.get(key)))) out.set(key, there);
  }
  return out;
}

/**
 * The marks after a merge the lane itself made, of main or of a branch of its own. `byHand` says whether it is
 * anything else than the two sides together: then a line of the lane's that is gone is one the lane dropped.
 * @param {Side} lane @param {Side} other @param {string[]} after @param {() => boolean} byHand @returns {Marks}
 */
export function join(lane, other, after, byHand) {
  const sides = [[lane, other], [other, lane]].map(([s, to]) => carried(s, to, after));
  const out = new Map();
  for (const key of new Set([...lane.marks.keys(), ...other.marks.keys()])) {
    const known = sides.filter((s) => s.was.has(key));
    const now = known.map((s) => s.now.get(key) ?? null);
    const lost = known.findIndex((s) => isCut(s.was.get(key)));
    out.set(key, now.find((m) => m && !isCut(m)) ?? (lost >= 0 ? now[lost] : byHand() ? null : now[0]));
  }
  return out;
}
