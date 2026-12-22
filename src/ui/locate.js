/**
 * Finds the lines a comment was written about after the file moved on.
 * A line is [type, text, flags]. Returns { hunk, from, to } with the match nearest to the old line number, or null.
 */
export function locate(comment, hunks) {
  const { quote } = comment;
  if (!quote.length) return null;
  let best = null;
  hunks.forEach((hunk, h) => {
    const numbers = lineNumbers(hunk);
    for (let at = 0; at + quote.length <= hunk.lines.length; at += 1) {
      if (!quote.every(([type, text], i) => hunk.lines[at + i][0] === type && hunk.lines[at + i][1] === text)) continue;
      const distance = Math.abs(rangeOf(hunk, at, at + quote.length - 1, numbers).start - comment.start);
      if (!best || distance < best.distance) best = { hunk: h, from: at, to: at + quote.length - 1, distance };
    }
  });
  return best && { hunk: best.hunk, from: best.from, to: best.to };
}

/** [old, new] line number for every line of a hunk; null where the line does not exist on that side. */
export function lineNumbers(hunk) {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  return hunk.lines.map(([type]) => [type === '+' ? null : oldLine++, type === '-' ? null : newLine++]);
}

/** Line range as a person would name it: in the new file, or in the old one if everything there was removed. */
export function rangeOf(hunk, from, to, numbers = lineNumbers(hunk)) {
  const part = numbers.slice(from, to + 1);
  const fresh = part.map(([, n]) => n).filter(Boolean);
  const list = fresh.length ? fresh : part.map(([o]) => o);
  return { side: fresh.length ? 'new' : 'old', start: list[0], end: list.at(-1) };
}
