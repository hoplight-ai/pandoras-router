// @ts-check
// survival.mjs — whether a file still holds a change that is known to have been in it.
//
// The question is never "would merging the change in again alter the file". Code repeats itself: `}`, a blank
// line and `return r;` belong to every function, and git lines a second merge up on them and puts a function
// in twice, without a conflict, in a file that already has it. So the change is taken OUT of the file
// instead, starting from a version that is known to hold it, and what could not be taken out is what the
// file has lost. Nothing here reads git or the disk.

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

/** How many more of each line `a` has than `b`. Lines they have equally many of are left out. */
export function net(a, b) {
  const n = new Map();
  for (const l of a) n.set(l, (n.get(l) ?? 0) + 1);
  for (const l of b) n.set(l, (n.get(l) ?? 0) - 1);
  for (const [l, k] of n) if (!k) n.delete(l);
  return n;
}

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

/** The same for `a` from `i` to `n` and `b` from `j` to `m` alone: a longest common subsequence (Myers). */
function fill(a, b, to, i, j, n, m) {
  for (; i < n && j < m && a[i] === b[j]; i++, j++) to[i] = j;
  while (n > i && m > j && a[n - 1] === b[m - 1]) to[--n] = --m;
  const [N, M] = [n - i, m - j];
  if (!N || !M) return;
  const most = Math.min(N + M, MOST);
  const v = new Int32Array(2 * most + 3);
  const mid = most + 1;
  const trace = [];
  for (let d = 0; d <= most; d++) {
    trace.push(v.slice(mid - d - 1, mid + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[mid + k - 1] < v[mid + k + 1]) ? v[mid + k + 1] : v[mid + k - 1] + 1;
      while (x < N && x - k < M && a[i + x] === b[j + x - k]) x++;
      v[mid + k] = x;
      if (x < N || x - k < M) continue;
      // Reached both ends: walk back through what each step started from.
      for (let [p, e, at] = [x, d, k]; e >= 0; e--) {
        const was = trace[e];
        const up = at === -e || (at !== e && was[at - 1 + e + 1] < was[at + 1 + e + 1]);
        const from = e ? (up ? was[at + 1 + e + 1] : was[at - 1 + e + 1] + 1) : 0;
        while (p > from) { p--; to[i + p] = j + p - at; }
        if (up) at++;
        else { at--; p--; }
      }
      return;
    }
  }
}

/** Stands for the lines of a change that are there, but not in its places. */
export const MOVED = '\0moved';

/** More than a brace or a blank. */
export const says = (l) => /\w/.test(l);

/**
 * Take a change out of a file. `held` is a version known to hold it, `bare` the same version without it, and
 * `now` the file. `left` is `now` without it. `gaps` is each place where it is not there to take out: `lost`,
 * the lines added that are missing (counted up) and the lines removed that are back (counted down), and
 * `instead`, what stands there. No gaps means the file holds all of it.
 * @param {string[]} held
 * @param {string[]} bare
 * @param {string[]} now
 * @returns {{left: string[], gaps: Array<{lost: Map<string, number>, instead: string[]}>}}
 */
export function takeOut(held, bare, now) {
  const { left, gaps, moved } = part(held, bare, now);
  // The same lines in another order are not the change: put back in, it has to give what is there.
  if (moved && !gaps.length && !same(part(bare, held, left).left, now)) gaps.push({ lost: new Map([[MOVED, 1]]), instead: [] });
  return { left, gaps };
}

/** `moved`: a line the change left alone stands somewhere else in `now` than between the same lines.
 * @returns {{left: string[], gaps: Array<{lost: Map<string, number>, instead: string[]}>, moved?: boolean}} */
function part(held, bare, now) {
  if (same(held, bare)) return { left: now, gaps: [] };
  if (same(held, now)) return { left: bare, gaps: [] };
  const [from, to] = [align(held, bare), align(held, now)];
  const size = held.length;
  const added = from.map((x) => x < 0);
  /** @type {Array<[number, number, number]>} each run of `bare` the change removed, and the line of `held` it stood before */
  const removed = [];
  for (let i = 0, next = 0; i <= size; i++) {
    const at = i < size ? from[i] : bare.length;
    if (at < 0) continue;
    if (at > next) removed.push([i, next, at]);
    next = at + 1;
  }
  // `}` before a new function or `}` after it: both say what was added, so the change is whole if either is.
  for (let i = 0; i < size; i++) {
    if (from[i] >= 0) continue;
    let end = i;
    while (end < size && from[end] < 0) end++;
    const [above, below] = [i ? from[i - 1] : -1, end < size ? from[end] : bare.length];
    const there = (by) => { for (let x = i + by; x < end + by; x++) if (to[x] < 0) return false; return true; };
    // In a row of equal lines nothing says which of them were added, so one missing is one of those.
    const alike = (by) => {
      const behind = by < 0 ? held.slice(end + by, end) : held.slice(i, i + by);
      return held.slice(Math.max(i, i + by), Math.min(end, end + by)).every((l) => behind.includes(l));
    };
    const slides = [];
    if (below === above + 1) {
      for (let by = -1; i + by >= 0 && from[i + by] === above + by + 1 && held[i + by] === held[end + by]; by--) slides.push(by);
      for (let by = 1; end + by <= size && from[end + by - 1] === below + by - 1 && held[i + by - 1] === held[end + by - 1]; by++) slides.push(by);
    }
    const best = (there(0) ? undefined : slides.find((by) => !alike(by) && there(by))) ?? slides.find((by) => alike(by) && !there(by));
    if (best) { added.fill(false, i, end); added.fill(true, i + best, end + best); }
    i = end;
  }

  const [inHeld, inBare, inNow] = [held, bare, now].map((v) => net(v, []));
  const gaps = new Map();
  const keptBefore = (i) => { let a = i - 1; while (a >= 0 && to[a] < 0) a--; return a; };
  /** What stands in `now` between the two lines of `held` that are still there around line `i`. */
  const between = (i) => {
    const a = keptBefore(i);
    let b = i;
    while (b < size && to[b] < 0) b++;
    return now.slice(a < 0 ? 0 : to[a] + 1, b < size ? to[b] : now.length);
  };
  const known = new Set(to);
  /** What stands in `now` where the change took lines out before line `i`: above or below what it put there instead. */
  const around = (i, sure = (_) => true) => {
    let [a, b] = [i - 1, i];
    while (a >= 0 && (to[a] < 0 || from[a] < 0 || !sure(held[a]))) a--;
    while (b < size && (to[b] < 0 || !sure(held[b]))) b++;
    const start = a < 0 ? 0 : to[a] + 1;
    return now.slice(start, b < size ? to[b] : now.length).filter((_, x) => !known.has(start + x));
  };
  const gapAt = (i) => {
    const a = keptBefore(i);
    if (!gaps.has(a)) gaps.set(a, { lost: new Map(), instead: between(i) });
    return gaps.get(a);
  };
  const drop = new Set();
  for (let i = 0; i < size; i++) {
    if (!added[i]) continue;
    if (to[i] >= 0) { drop.add(to[i]); continue; }
    const { lost } = gapAt(i);
    lost.set(held[i], (lost.get(held[i]) ?? 0) + 1);
  }
  const back = new Map(); // line of `now` -> the removed lines to put before it
  for (const [i, start, end] of removed) {
    const run = bare.slice(start, end);
    // Lines that stood once, and that `held` has nowhere, are back when `now` has them all, or one of them
    // where it stood: somebody else's new function may well say `return x;` too. Lines that
    // repeat are back when they all stand where the change took them out: at either end of a repeat, since both say the same.
    const more = (l) => (inNow.get(l) ?? 0) > (inHeld.get(l) ?? 0);
    const own = run.filter((l) => !inHeld.has(l) && inBare.get(l) === 1 && says(l));
    const at = [i];
    if (!(from[i - 1] !== start - 1 || (i < size && from[i] !== end))) {
      for (let by = 1; from[i - by] === start - by && bare[start - by] === bare[end - by]; by++) at.push(i - by);
      for (let by = 0; i + by < size && from[i + by] === end + by && bare[start + by] === bare[end + by]; by++) at.push(i + by + 1);
    }
    const undone = own.length ? own.every(more) || own.some((l) => more(l) && around(i, (l) => [inHeld, inBare, inNow].every((n) => n.get(l) === 1)).includes(l)) : run.every(more) && at.some((i) => { const there = net(around(i), []); return [...net(run, [])].every(([l, k]) => (there.get(l) ?? 0) >= k); });
    const before = keptBefore(i);
    const put = before < 0 ? 0 : to[before] + 1;
    back.set(put, [...(back.get(put) ?? []), ...run.filter((l) => !undone || !more(l))]);
    if (!undone) continue;
    const gap = gapAt(i);
    for (const l of run.filter(more)) {
      gap.lost.set(l, (gap.lost.get(l) ?? 0) - 1);
      if (!gap.instead.includes(l)) gap.instead.push(l);
    }
  }
  const left = [];
  for (let i = 0; i <= now.length; i++) {
    left.push(...(back.get(i) ?? []));
    if (i < now.length && !drop.has(i)) left.push(now[i]);
  }
  const moved = held.some((l, i) => to[i] < 0 && !added[i] && inHeld.get(l) === 1 && inNow.get(l) === 1);
  return { left, gaps: [...gaps.values()], moved };
}

/**
 * The gaps a later version has not closed. `later` is what `takeOut` finds missing in that one. A gap is
 * closed when the work is there again, and when what stood instead of it has been written over in its turn.
 */
export function stillOpen(gaps, later) {
  return gaps.filter((gap) => later.some((now) => now.lost.has(MOVED) || ([...gap.lost].some(([l, k]) => k * (now.lost.get(l) ?? 0) > 0)
    && (!gap.instead.some(says) || gap.instead.some((l) => says(l) && now.instead.includes(l))))));
}
