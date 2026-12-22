import { locate, rangeOf } from './ui/locate.js';

const MAX_QUOTE = 14;

/** The comments and the undone changes as one message for the agent. Empty string when there is nothing to say. */
export function buildPrompt({ comments, files, undone }) {
  const parts = [];
  if (comments.length) {
    parts.push(`I reviewed your changes. Please address ${comments.length === 1 ? 'this comment' : `these ${comments.length} comments`}.`);
    comments.forEach((comment, i) => parts.push(commentBlock(comment, i, files, comments.length)));
  }
  if (undone.length) {
    parts.push(`${comments.length ? 'I also undid' : 'I reviewed your changes and undid'} ${undone.length === 1 ? 'the change' : 'the changes'} below in the working tree. Do not bring ${undone.length === 1 ? 'it' : 'them'} back unless I ask. If other code depends on ${undone.length === 1 ? 'it' : 'them'}, adjust that code.`);
    for (const entry of undone) parts.push(undoneBlock(entry));
  }
  return parts.length ? `${parts.join('\n\n')}\n` : '';
}

function commentBlock(comment, i, files, total) {
  const file = files.find((f) => f.path === comment.path);
  const place = file && locate(comment, file.hunks);
  const range = place ? rangeOf(file.hunks[place.hunk], place.from, place.to) : comment;
  const lines = range.start ? `:${range.start}${range.end > range.start ? `-${range.end}` : ''}` : '';
  const note = !comment.quote.length ? '' : place ? (range.side === 'old' ? ' (removed lines, numbers from the old version)' : '') : ' (this code has changed since I commented)';
  const number = total > 1 ? `${i + 1}. ` : '';
  return [`${number}${comment.path}${lines}${note}`, fence(comment.quote, comment.quote.length), comment.body].filter(Boolean).join('\n');
}

function undoneBlock({ kind, path, quote }) {
  const verb = { A: 'new file, deleted again', D: 'deletion, the file is back', R: `rename from ${quote.oldPath}, the old name is back` }[quote.status];
  const what = verb && (kind === 'file' || quote.status !== 'R') ? ` (${verb})` : kind === 'file' ? ' (all changes in this file)' : '';
  const line = kind === 'change' && !verb && quote.line ? `:${quote.line}` : '';
  return [`- ${path}${line}${what}`, quote.status === 'M' || kind === 'change' && quote.status === 'R' ? fence(quote.lines, quote.total) : ''].filter(Boolean).join('\n');
}

function fence(lines, total) {
  if (!lines.length) return '';
  const shown = lines.slice(0, MAX_QUOTE).map(([type, text]) => `${type}${text}`);
  if (total > shown.length) shown.push(`... ${total - shown.length} more lines`);
  // The fence must be longer than any run of backticks inside the quote.
  const longest = Math.max(2, ...shown.flatMap((l) => (l.match(/`+/g) ?? []).map((t) => t.length)));
  const mark = '`'.repeat(longest + 1);
  return `${mark}diff\n${shown.join('\n')}\n${mark}`;
}
