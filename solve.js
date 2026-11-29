// diff-speed-01 v3: a fast drop-in for makefun-diff 1.0.0.
//
// Returns exactly the reference's answer on every input: the same line
// tokenisation, the same common prefix/suffix trim, the same greedy Myers
// search (deletion wins a tie, no move past either text's end, no edge
// pruning), and the same patch format (3 context lines, runs at most 6 kept
// lines apart share a hunk).
//
// Speed comes from running the search on small integer line ids (one Map pass
// interns the lines, so every snake step is an int comparison) in flat
// Int32Array V-tables, one per edit depth, instead of the reference's
// per-step objects and linked path lists; the one edit script is rebuilt by
// walking those tables back, which reproduces the reference's greedy choices
// exactly, tie for tie. The tables store x + 1 (0 = no path), so a fresh
// zero-filled table needs no sentinel pass, and each table's snake runs
// against a sentinel-terminated id array, so it needs no bounds checks.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
export function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The runs of the edit script of aa[0..n) into bb[0..m): [{ kind, count }],
 * in order — exactly the script the reference's editRuns returns for the same
 * token arrays. aa and bb carry a sentinel past their end (aa[n] = -1,
 * bb[m] = -2, never equal to a line id or to each other), so a snake stops
 * there without bounds checks.
 *
 * Vs[d] is an Int32Array of length d + 1; Vs[d][i] is the old lines consumed
 * x after the snake on diagonal k = 2*i - d, plus one (0 = no path of d edits
 * reaches that diagonal). Storing every depth lets the walk-back below replay
 * the forward pass's choices instead of carrying a history on every path.
 */
function editRuns(aa, bb, n, m) {
  const Vs = [];
  // d = 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (aa[x] === bb[y]) {
    x++;
    y++;
  }
  const v0 = new Int32Array(2);
  v0[0] = x + 1; // v0[1] stays 0: the spare slot the next depth reads as "no path"
  Vs.push(v0);
  if (x === n && y === m) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let D = 0;
  let kD = 0;
  outer: for (let d = 1; d <= n + m; d++) {
    const prev = Vs[d - 1];
    const cur = new Int32Array(d + 2); // one spare slot, stays 0, so prev[i] below needs no bounds check
    Vs.push(cur);
    // down is prev[i - 1], the deletion source, carried from the last step;
    // right is prev[i], the insertion source, read once here.
    let down = 0;
    let k = -d;
    for (let i = 0; i <= d; i++, k += 2) {
      const right = prev[i]; // prev[d] is the spare 0 at i = d
      const canRemove = down !== 0 && down <= n;
      const canAdd = right !== 0 && right - k <= m + 1;
      if (canRemove || canAdd) {
        // The reference's tie-break: the candidate further into the old
        // text, and the deletion when both reach one point.
        let nx;
        if (canRemove && (!canAdd || down + 1 >= right)) nx = down;
        else nx = right - 1;
        let ny = nx - k;
        while (aa[nx] === bb[ny]) {
          nx++;
          ny++;
        }
        cur[i] = nx + 1;
        if (nx === n && ny === m) {
          D = d;
          kD = k;
          break outer;
        }
      }
      down = right;
    }
  }

  // Walk back from (D, kD) to (0, 0): at each depth the same guards and the
  // same tie-break decide the move the forward pass took there.
  const steps = [];
  let k = kD;
  let cx = Vs[D][(kD + D) / 2];
  for (let d = D; d >= 1; d--) {
    const prev = Vs[d - 1];
    const i = (k + d) / 2;
    const down = i >= 1 ? prev[i - 1] : 0;
    const right = i <= d - 1 ? prev[i] : 0;
    const canRemove = down !== 0 && down <= n;
    const canAdd = right !== 0 && right - k <= m + 1;
    const del = canRemove && (!canAdd || down + 1 >= right);
    const xStart = del ? down : right - 1;
    steps.push({ move: del ? DELETE : INSERT, snake: cx - 1 - xStart });
    cx = del ? down : right;
    k = del ? k - 1 : k + 1;
  }
  // cx is now the d = 0 table's value; its snake's length is cx - 1.
  const runs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  push(KEEP, cx - 1);
  for (let s = steps.length - 1; s >= 0; s--) {
    push(steps[s].move, 1);
    push(KEEP, steps[s].snake);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;

  // Intern the lines to small ids, so the search compares ints, not strings.
  const ids = new Map();
  const aid = new Int32Array(n);
  const bid = new Int32Array(m);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    const s = a[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    aid[i] = id;
  }
  for (let j = 0; j < m; j++) {
    const s = b[j];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    bid[j] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aid[prefix] === bid[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aid[n - 1 - suffix] === bid[m - 1 - suffix]) suffix++;
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;
  // The middle's id arrays, sentinel-terminated for the search's snakes.
  const aa = new Int32Array(N + 1);
  aa.set(aid.subarray(prefix, n - suffix));
  aa[N] = -1;
  const bb = new Int32Array(M + 1);
  bb.set(bid.subarray(prefix, m - suffix));
  bb[M] = -2;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(aa, bb, N, M));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}
