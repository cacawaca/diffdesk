// Which words changed inside a changed line.

const MAX_TOKENS = 400;
const MAX_PAIRING = 60;
const SIMILAR = 0.45;

const cut = (text) => text.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];

/** Share of common words, longer ones counting more, but only up to a point: one new hash must not outweigh the rest of a line. */
function similarity(a, b) {
  const weight = (t) => Math.min(t.length, 8);
  const count = new Map();
  let total = 0;
  for (const t of a) if (t.trim()) { count.set(t, (count.get(t) ?? 0) + 1); total += weight(t); }
  let common = 0;
  for (const t of b) {
    if (!t.trim()) continue;
    total += weight(t);
    const left = count.get(t) ?? 0;
    if (left > 0) { common += weight(t); count.set(t, left - 1); }
  }
  return total ? (2 * common) / total : 1;
}

/** Matches removed with added lines, keeping their order, so that the pairs look alike. Returns [oldIndex, newIndex] pairs. */
export function pairLines(removed, added) {
  const a = removed.map(cut);
  const b = added.map(cut);
  if (a.length > MAX_PAIRING || b.length > MAX_PAIRING) {
    return a.slice(0, b.length).map((_, i) => [i, i]).filter(([i]) => similarity(a[i], b[i]) >= SIMILAR);
  }
  const score = Array.from({ length: a.length + 1 }, () => new Float64Array(b.length + 1));
  const like = a.map((x) => b.map((y) => { const s = similarity(x, y); return s >= SIMILAR ? s : 0; }));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      score[i][j] = Math.max(score[i + 1][j], score[i][j + 1], like[i][j] ? like[i][j] + score[i + 1][j + 1] : 0);
    }
  }
  const pairs = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (like[i][j] && score[i][j] === like[i][j] + score[i + 1][j + 1]) { pairs.push([i, j]); i += 1; j += 1; }
    else if (score[i][j] === score[i + 1][j]) i += 1;
    else j += 1;
  }
  return pairs;
}

/** Character ranges [start, end) that differ, for the old and the new line. */
export function changedWords(oldText, newText) {
  const a = cut(oldText);
  const b = cut(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a.at(-1 - tail) === b.at(-1 - tail)) tail += 1;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  const keepA = new Set();
  const keepB = new Set();
  if (n * m > 0 && n <= MAX_TOKENS && m <= MAX_TOKENS) {
    const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i][j] = a[head + i] === b[head + j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    for (let i = 0, j = 0; i < n && j < m;) {
      if (a[head + i] === b[head + j]) { keepA.add(head + i); keepB.add(head + j); i += 1; j += 1; }
      else if (table[i + 1][j] >= table[i][j + 1]) i += 1; else j += 1;
    }
  }
  return [ranges(a, head, a.length - tail, keepA), ranges(b, head, b.length - tail, keepB)];
}

function ranges(tokens, from, to, keep) {
  const found = [];
  let at = 0;
  tokens.forEach((token, i) => {
    const changed = i >= from && i < to && !keep.has(i);
    const last = found.at(-1);
    if (changed && last && last[1] === at) last[1] = at + token.length;
    // A lone space between two changed words reads better as part of the change.
    else if (changed && last && /^\s+$/.test(tokens[i - 1] ?? '') && last[1] === at - tokens[i - 1].length) last[1] = at + token.length;
    else if (changed) found.push([at, at + token.length]);
    at += token.length;
  });
  return found;
}

/** Cuts highlighted tokens at the changed ranges: [kind, text, changed]. */
export function mark(tokens, changed) {
  if (!changed?.length) return tokens;
  const out = [];
  let at = 0;
  for (const [kind, text] of tokens) {
    let from = 0;
    while (from < text.length) {
      const pos = at + from;
      const inside = changed.find(([s, e]) => pos >= s && pos < e);
      const next = inside ? inside[1] : changed.find(([s]) => s > pos)?.[0] ?? Infinity;
      const to = Math.min(text.length, next - at);
      out.push([kind, text.slice(from, to), Boolean(inside)]);
      from = to;
    }
    at += text.length;
  }
  return out;
}
