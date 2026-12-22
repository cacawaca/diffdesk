import { highlight, languageOf } from './highlight.js';
import { changedWords, mark, pairLines } from './words.js';
import { lineNumbers, locate, rangeOf } from './locate.js';
import { createPress } from './press.js';

const $ = (id) => document.getElementById(id);
const side = $('side');
const main = $('main');
const dialog = $('dialog');

const LONG = 400;               // lines of one change that are shown without asking
const INDENT_MATTERS = /\.(py|pyi|ya?ml|haml|pug|sass|fs|coffee|nim)$|(^|\/)[Mm]akefile$/;

let data = null;
let units = [];
let current = null;             // id of the change the keys act on
let composer = null;            // { target, node, input }
const order = [];               // paths in the order they first appeared, so files do not jump around
const loaded = new Map();       // large files, by path
const folds = new Map();        // unit id -> true (folded) or false (open), when the user chose
const split = new Set();        // hunks taken apart with "s"
const rendered = new Map();     // path -> { signature, node }

/** Builds an element. Text always goes in as text nodes: nothing on this page is parsed as HTML. */
function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
  return node;
}

let writes = 0;  // requests that change something, ever
let pending = 0; // and those without an answer yet

async function api(name, body) {
  if (body === undefined) return request(name);
  writes += 1;
  pending += 1;
  try { return await request(name, body); } finally { pending -= 1; }
}

async function request(name, body) {
  const response = await fetch(`api/${name}`, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error ?? 'Something went wrong.'), result, { status: response.status });
  return result;
}

// ---------------------------------------------------------------- model

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const signed = (lines) => ({ plus: lines.filter((l) => l[0] === '+').length, minus: lines.filter((l) => l[0] === '-').length });

function fileUnit(file) {
  const keys = file.allKeys?.length ? file.allKeys : [file.key];
  return { id: `file:${file.path}`, file, whole: true, keys, risks: file.risks, line: null };
}

function unitsOf(file) {
  const list = [];
  if (!file.hunks.length || file.oldPath || file.modeChange) list.push(fileUnit(file));
  file.hunks.forEach((hunk, h) => {
    const apart = split.has(hunk.runs[0].key) && hunk.runs.length > 1;
    const pieces = apart ? hunk.runs.map((run) => [run]) : [hunk.runs];
    pieces.forEach((runs, i) => {
      const from = i === 0 ? 0 : hunk.runs[i - 1].to + 1;
      const to = i === pieces.length - 1 ? hunk.lines.length - 1 : runs.at(-1).to;
      const changed = rangeOf(hunk, runs[0].from, runs.at(-1).to);
      list.push({
        id: runs[0].key + (apart ? '/part' : ''), file, hunk, h, runs, from, to, keys: runs.map((r) => r.key), line: changed.start, range: changed,
        risks: i === 0 ? hunk.risks : [], quiet: runs.every((r) => r.quiet) ? (runs.every((r) => r.quiet === 'eol') ? 'eol' : 'space') : null, apart,
      });
    });
  });
  const kept = new Set(data.kept);
  const comments = data.comments.filter((c) => c.path === file.path);
  for (const unit of list) {
    unit.comments = comments.filter((c) => {
      const place = c.place;
      return place ? unit.h === place.hunk && place.to >= unit.from && place.to <= unit.to : unit === list[0];
    });
    unit.kept = unit.keys.every((k) => kept.has(k));
    unit.reviewed = unit.kept || unit.comments.length > 0;
  }
  return list;
}

function isFolded(unit) {
  if (folds.has(unit.id)) return folds.get(unit.id);
  if (unit.whole) return false;
  if (unit.kept) return true;
  if (unit.comments.length || composer?.target.path === unit.file.path) return false;
  if (unit.quiet && !INDENT_MATTERS.test(unit.file.path)) return true;
  if (unit.file.risks.some((r) => r.rule === 'lock-file')) return true;
  const count = unit.to - unit.from;
  return count > LONG || (unit.file.status === 'D' && count > 40);
}

function arrange(next) {
  const weight = (f) => Math.max(0, ...f.risks.map((r) => r.weight), ...f.hunks.flatMap((x) => x.risks.map((r) => r.weight)));
  const low = (f) => f.risks.some((r) => r.rule === 'lock-file') || (f.hunks.length > 0 && !INDENT_MATTERS.test(f.path) && f.hunks.every((x) => x.runs.every((r) => r.quiet)));
  const rank = (f) => (weight(f) >= 50 ? 1000 - weight(f) : low(f) ? 3000 : 2000);
  const known = new Set(order);
  const fresh = next.files.filter((f) => !known.has(f.path)).sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
  if (!order.length) order.push(...fresh.map((f) => f.path));
  else for (const f of fresh) order.splice(rank(f) < 1000 ? 0 : order.length, 0, f.path);
  const position = new Map(order.map((p, i) => [p, i]));
  next.files.sort((a, b) => position.get(a.path) - position.get(b.path));
}

function accept(next) {
  for (const [i, file] of next.files.entries()) {
    const full = loaded.get(file.path);
    if (full?.rev === file.rev) next.files[i] = { ...full, risks: file.risks };
    else loaded.delete(file.path);
  }
  arrange(next);
  data = next;
  for (const comment of data.comments) {
    comment.place = locate(comment, data.files.find((f) => f.path === comment.path)?.hunks ?? []);
  }
}

// ---------------------------------------------------------------- mouse

/** Names what a click at this point would do: which button, of which change or file. */
function spot(x, y) {
  const button = document.elementFromPoint(x, y)?.closest('button');
  if (!button) return null;
  const owner = button.closest('.unit')?.dataset.id ?? button.closest('.file')?.getAttribute('aria-label') ?? button.dataset.key ?? button.parentElement.id;
  return `${owner}|${button.dataset.act ?? button.textContent}`;
}
const press = createPress({ spot, now: () => performance.now() });
let usesMouse = false;

/** The change that must not move during a redraw: the one under the mouse, or else the selected one. */
function anchorUnit() {
  if (usesMouse && press.point) {
    const under = document.elementFromPoint(press.point.x, press.point.y);
    const unit = under?.closest('.unit') ?? [...(under?.closest('.file')?.querySelectorAll('.unit') ?? [])].find(onScreen);
    if (unit) return unit;
  }
  return document.querySelector('.unit.current');
}

const actsOnFiles = (event) => event.target.closest?.('.actions button, #toast button');
let ignored = false;
document.addEventListener('pointermove', (event) => {
  usesMouse = true;
  if (press.down && event.buttons === 0) press.release(); // dragging a scroll bar ends without a pointerup
  press.move(event.clientX, event.clientY);
}, true);
document.addEventListener('pointerdown', (event) => {
  usesMouse = true;
  ignored = !press.press(event.clientX, event.clientY) && Boolean(actsOnFiles(event));
}, true);
for (const name of ['pointerup', 'pointercancel']) document.addEventListener(name, () => press.release(), true);
addEventListener('blur', () => press.release());
document.documentElement.addEventListener('pointerleave', () => press.leave());
document.addEventListener('mousedown', (event) => { if (ignored) { event.preventDefault(); event.stopImmediatePropagation(); } }, true);
document.addEventListener('click', (event) => {
  // detail is 0 for Enter and Space, and 2 for the second half of a double click.
  if (event.detail === 0 || !actsOnFiles(event) || (!ignored && event.detail === 1)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (ignored) toast('The page moved just before your click, so nothing was done. Click again.');
}, true);

// ---------------------------------------------------------------- drawing

function draw() {
  press.watch(redraw);
}

function redraw() {
  const anchor = anchorUnit();
  const before = anchor?.getBoundingClientRect();
  const hadFocus = document.activeElement;
  const caret = composer && hadFocus === composer.input ? [composer.input.selectionStart, composer.input.selectionEnd] : null;

  const path = currentUnit()?.file.path;
  units = data.files.flatMap(unitsOf);
  if (!units.some((u) => u.id === current)) {
    current = (units.find((u) => u.file.path === path) ?? units.find((u) => !u.reviewed) ?? units[0])?.id ?? null;
  }
  drawSide();
  drawMain();
  markCurrent();

  if (caret) { composer.input.focus({ preventScroll: true }); composer.input.setSelectionRange(...caret); }
  const now = anchor && unitNode(anchor.dataset.id)?.getBoundingClientRect();
  // Keep what the user looks at in place when something above it changed.
  if (before && now && before.bottom > 0 && before.top < innerHeight) scrollBy(0, now.top - before.top);
  const left = units.filter((u) => !u.reviewed).length;
  document.title = `${left ? `${left} to review` : 'All reviewed'} · ${data.repo}`;
}

const nameParts = (path) => {
  const cut = path.replace(/\/$/, '').lastIndexOf('/') + 1;
  return [path.slice(0, cut), path.slice(cut)];
};
const counts = (plus, minus) => [plus > 0 && h('span', { class: 'plus' }, `+${plus}`), plus > 0 && minus > 0 && ' ', minus > 0 && h('span', { class: 'minus' }, `−${minus}`)];

function drawSide() {
  const top = side.querySelector('.lists')?.scrollTop ?? 0;
  const focusKey = side.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const reviewed = units.filter((u) => u.reviewed).length;
  const first = units.filter((u) => !u.reviewed).flatMap((u) => u.risks.concat(u.whole || u !== units.find((x) => x.file === u.file) ? [] : u.file.risks).filter((r) => r.weight >= 50).map((r) => ({ u, r })))
    .sort((a, b) => b.r.weight - a.r.weight);
  const here = units.find((u) => u.id === current)?.file.path;
  const said = data.comments.length + data.unsent;

  side.replaceChildren(
    h('div', { class: 'where' },
      h('strong', null, data.repo), h('div', { class: 'branch' }, `${data.branch ?? ''}${data.ref ? ` since ${data.ref}` : ''}`),
      units.length > 0 && [h('progress', { max: units.length, value: reviewed, 'aria-label': 'Reviewed changes' }),
        h('div', { class: 'muted' }, reviewed === units.length ? 'All changes reviewed' : `${reviewed} of ${plural(units.length, 'change')} reviewed`)]),
    h('nav', { class: 'lists', 'aria-label': 'Changed files' },
      first.length > 0 && [h('h2', null, 'Look here first'), h('div', { class: 'first' }, first.slice(0, 8).map(({ u, r }, i) => {
        const [dir, name] = nameParts(u.file.path);
        return h('button', { 'data-key': `risk:${u.id}:${r.rule}`, title: `${dir}${name}`, 'aria-label': `${r.text}, ${dir}${name}`, onclick: () => select(u.id, { scroll: true }) },
          r.text !== first[i - 1]?.r.text && h('span', { class: 'name' }, r.text), h('span', { class: 'dir' }, `${name}${u.line ? `:${u.line}` : ''}`));
      }))],
      data.files.length > 0 && [h('h2', null, plural(data.files.length, 'file')), data.files.map((file) => {
        const own = units.filter((u) => u.file === file);
        const left = own.filter((u) => !u.reviewed).length;
        const [dir, name] = nameParts(file.path);
        return h('button', {
          'data-key': `file:${file.path}`, class: left ? '' : 'done', 'aria-current': file.path === here ? 'true' : null, title: file.path,
          onclick: () => select((own.find((u) => !u.reviewed) ?? own[0]).id, { scroll: 'file' }),
        }, h('span', { class: 'name' }, name), h('span', { class: 'count' }, left ? counts(file.added, file.removed) : 'done'), dir && h('span', { class: 'dir' }, dir));
      })]),
    h('div', { class: 'hand' },
      h('button', { class: 'solid', 'data-key': 'prompt', disabled: !said && !data.wait, onclick: showPrompt }, data.wait ? 'Finish review' : 'Review for the agent'),
      h('div', { class: 'muted' }, said ? [data.comments.length && plural(data.comments.length, 'comment'), data.unsent && `${data.unsent} undone`].filter(Boolean).join(', ') : 'No comments yet'),
      h('div', { class: 'view' },
        h('button', { 'data-key': 'view', 'aria-pressed': String(viewIsSplit()), title: 'Old and new next to each other (v)', onclick: toggleView }, 'Side by side'),
        h('button', { 'data-key': 'wrap', 'aria-pressed': String(wraps()), title: 'Break long lines (w)', onclick: toggleWrap }, 'Wrap'),
        h('button', { 'data-key': 'keep-all', disabled: !units.some((u) => !u.reviewed), title: 'Mark everything as reviewed, so that only later changes stand out', onclick: keepAll }, 'Keep all'),
        h('button', { 'data-key': 'history', onclick: showHistory, title: 'Undone changes (h)' }, 'Undone'),
        h('button', { 'data-key': 'help', onclick: showHelp }, 'Keys'))),
  );
  side.querySelector('.lists').scrollTop = top;
  if (focusKey) [...side.querySelectorAll('[data-key]')].find((n) => n.dataset.key === focusKey)?.focus({ preventScroll: true });
}

const viewIsSplit = () => (data.prefs.view ?? 'unified') === 'split';
const wraps = () => data.prefs.wrap ?? false;

function drawMain() {
  main.classList.toggle('wrap', wraps());
  const nodes = [];
  if (data.stagedOnly.length) {
    nodes.push(h('div', { class: 'notice' }, `${plural(data.stagedOnly.length, 'file')} on disk ${data.stagedOnly.length === 1 ? 'has' : 'have'} no changes, but a change (or deletion) is still staged and would be committed: `,
      h('code', null, data.stagedOnly.slice(0, 6).join(', ')), data.stagedOnly.length > 6 && ' …', ' To unstage: ', h('code', null, `git restore --staged -- ${data.stagedOnly.length === 1 ? quoteArg(data.stagedOnly[0]) : '.'}`)));
  }
  for (const note of data.notes) nodes.push(h('div', { class: 'notice' }, note));
  for (const file of data.files) {
    const own = units.filter((u) => u.file === file);
    const signature = JSON.stringify([file.rev, file.risks, file.stagedDiffers, file.hunks.length, data.prefs, own.map((u) => [u.id, u.kept, isFolded(u), u.h, u.line, u.comments]),
      composer?.target.path === file.path ? composer.serial : null]);
    if (rendered.get(file.path)?.signature !== signature) rendered.set(file.path, { signature, node: drawFile(file, own) });
    nodes.push(rendered.get(file.path).node);
  }
  const paths = new Set(data.files.map((f) => f.path));
  for (const path of rendered.keys()) if (!paths.has(path)) rendered.delete(path);
  const lost = data.comments.filter((c) => !paths.has(c.path));
  if (composer && !paths.has(composer.target.path)) nodes.unshift(composer.node);
  if (lost.length) nodes.push(h('section', { class: 'file' }, h('header', null, h('h3', null, 'Comments on files that have no changes now')), lost.map(drawComment)));
  if (!data.files.length) {
    nodes.push(h('div', { class: 'empty' }, h('strong', null, `Nothing has changed since ${data.ref ?? 'the last commit'}.`),
      h('p', { class: 'muted' }, 'Leave this page open. It updates by itself when an agent, or you, edits a file.')));
  }
  main.replaceChildren(...nodes);
}

const quoteArg = (path) => (/^[\w./-]+$/.test(path) ? path : `"${path}"`);
const STATUS = { A: 'new', D: 'deleted', T: 'type changed', C: 'copied' };
const bytes = (n) => (n < 1024 ? `${n} bytes` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function drawFile(file, own) {
  const [dir, name] = nameParts(file.path);
  const left = own.some((u) => !u.kept);
  const facts = [
    STATUS[file.status] && h('span', null, STATUS[file.status]), file.oldPath && h('span', null, `renamed from ${file.oldPath}`),
    file.modeChange && h('span', null, `mode ${file.modeChange.map((m) => m.slice(3)).join(' → ')}`),
    file.binary && h('span', null, `binary, ${bytes(file.size)}`), file.bigNew && h('span', null, bytes(file.size)),
    file.encoding !== 'utf-8' && h('span', { class: 'muted', title: 'Not valid UTF-8. The encoding is a guess and only affects the display.' }, `shown as ${file.encoding}`),
    h('span', { class: 'count' }, counts(file.added, file.removed)),
    file.risks.map((r) => h('span', { class: 'warn' }, r.text)),
  ];
  return h('section', { class: 'file', 'aria-label': file.path },
    h('header', null, h('h3', null, h('span', { class: 'muted' }, dir), h('b', null, name)), h('div', { class: 'facts' }, facts),
      h('div', { class: 'actions' },
        h('button', { 'data-act': 'keep', title: left ? 'Mark the whole file as reviewed (A)' : 'Review this file again (A)', onclick: (event) => keepFile(file, event) }, swap(left, 'Keep file', 'Review again')),
        !file.reason && h('button', { title: 'Put the whole file back to the old version (U)', onclick: (event) => undoFile(file, event) }, 'Undo file'))),
    file.reason && h('p', { class: 'fact' }, file.reason),
    file.stagedDiffers && h('p', { class: 'fact' }, 'An older version of this file is staged. diffdesk shows and changes only the file on disk; run git add when you are done.'),
    own.map(drawUnit));
}

function wholeText({ file }) {
  if (file.large) return `${file.lineCount} lines of changes.`;
  if (file.bigNew) return 'A big new file. Its text is not shown.';
  if (file.binary) return file.status === 'D' ? 'Binary file deleted.' : 'Binary file. There is no text to compare.';
  if (file.oldPath) return file.hunks.length ? 'Renamed, and changed below.' : 'Renamed, the text is the same.';
  if (file.modeChange) return 'The file mode changed.';
  if (file.reason) return 'Not shown here.';
  if (file.status === 'A' || file.status === 'D') return 'Empty file.';
  return 'Changed.';
}

const swap = (first, a, b) => h('span', { class: 'swap', 'data-alt': first ? b : a }, first ? a : b);

/** git names the function above the first line of context. If another one starts before the change, that name misleads. */
const insideNext = (hunk, run) => hunk.lines.slice(0, run.from + 1).some(([, text]) => /^[\p{L}_$#@]/u.test(text));

function drawUnit(unit) {
  const { file, hunk } = unit;
  const folded = isFolded(unit);
  const part = hunk ? hunk.lines.slice(unit.from, unit.to + 1) : [];
  const { plus, minus } = signed(part);
  const range = unit.range && `${unit.range.start}${unit.range.end > unit.range.start ? `–${unit.range.end}` : ''}`;
  const quiet = unit.quiet && { eol: 'Only line endings changed', space: 'Only white space changed' }[unit.quiet];
  // Preventing the default on mousedown keeps text selected, so that Comment can use the selection.
  const button = (label, key, action, title) => h('button', { 'data-act': key, onmousedown: (event) => event.preventDefault(), onclick: (event) => { select(unit.id); action(unit, event); }, title }, label, h('kbd', { 'aria-hidden': 'true' }, key));

  const node = h('div', {
    class: `unit${unit.reviewed ? ' reviewed' : ''}`, tabindex: '-1', role: 'group', 'data-id': unit.id,
    'aria-label': `${file.path}${range ? `, line ${range}` : ''}${unit.kept ? ', kept' : ''}`,
    onmousedown: () => select(unit.id, { focus: false }),
  },
  h('div', { class: 'bar' }, h('div', { class: 'what' },
    unit.whole ? h('span', null, wholeText(unit)) : h('span', { class: 'lines' }, range),
    unit.kept && h('b', null, 'Kept'),
    folded && h('span', { class: 'lines' }, counts(plus, minus)),
    !unit.whole && unit.risks.map((r) => h('span', { class: 'warn' }, r.text)),
    quiet && h('span', { class: 'muted' }, quiet),
    hunk?.section && !insideNext(hunk, unit.runs[0]) && h('span', { class: 'section', title: hunk.section }, hunk.section.trim())),
    h('div', { class: 'actions' },
      unit.whole && file.large && !file.hunks.length && button('Load', 'o', toggleFold, 'Load and show the text (o)'),
      !unit.whole && (folded || unit.kept || folds.has(unit.id) || part.length > LONG) && button(swap(folded, 'Show', 'Fold'), 'o', toggleFold, 'Show or fold this change (o)'),
      !unit.whole && hunk.runs.length > 1 && button(swap(unit.apart, 'Join', 'Split'), 's', toggleSplit, 'Take this apart into smaller changes (s)'),
      button(swap(unit.kept, 'Not yet', 'Keep'), 'a', keepUnit, unit.kept ? 'Mark as not reviewed (a)' : 'Mark as reviewed (a)'),
      !file.reason && button(unit.whole && file.hunks.length ? (file.oldPath ? 'Undo rename' : 'Undo file') : 'Undo', 'u', undoUnit, 'Take this change out of the file (u)'),
      button('Comment', 'c', commentOnUnit, 'Write a comment for the agent (c)'))),
  !folded && hunk && h('div', { class: 'scroll' }, viewIsSplit() ? drawSplit(unit) : drawUnified(unit)),
  unit.comments.filter((c) => !c.place || folded || !hunk).map(drawComment),
  composer && composer.target.path === file.path && unitOfComposer(file) === unit && (folded || !hunk || !composerPlace(file)) && composer.node);
  return node;
}

const composerPlace = (file) => locate(composer.target, file.hunks);
function unitOfComposer(file) {
  const place = composerPlace(file);
  const own = units.filter((u) => u.file === file);
  return place ? own.find((u) => u.h === place.hunk && place.to >= u.from && place.to <= u.to) : own[0];
}

function drawComment(comment) {
  const moved = comment.quote.length > 0 && !comment.place;
  return h('div', { class: 'note' }, h('p', null, comment.body),
    h('div', { class: 'meta' }, moved && h('span', null, `Written for line ${comment.start}, which has changed since`),
      h('button', { onclick: () => compose({ ...comment }) }, 'Edit'),
      h('button', { onclick: () => run(async () => {
        await api('uncomment', { id: comment.id });
        await refresh();
        toast('Comment deleted.', ['Put back', null, () => run(async () => { await api('comment', comment); await refresh(); })]);
      }) }, 'Delete')));
}

/** Changed parts of paired lines, and the pairs themselves for the side-by-side view. */
function compareRun(hunk, run) {
  const removed = [];
  const added = [];
  for (let i = run.from; i <= run.to; i += 1) (hunk.lines[i][0] === '-' ? removed : added).push(i);
  const pairs = pairLines(removed.map((i) => hunk.lines[i][1]), added.map((i) => hunk.lines[i][1])).map(([a, b]) => [removed[a], added[b]]);
  const marks = new Map();
  for (const [a, b] of pairs) {
    const [old, now] = changedWords(hunk.lines[a][1], hunk.lines[b][1]);
    marks.set(a, old);
    marks.set(b, now);
  }
  return { removed, added, pairs, marks };
}

function prepare(unit) {
  const { hunk, file } = unit;
  hunk.tokens ??= highlight(hunk.lines, languageOf(file.path));
  hunk.numbers ??= lineNumbers(hunk);
  hunk.compared ??= new Map(hunk.runs.map((r) => [r, compareRun(hunk, r)]));
  // Show line endings only where both kinds meet, otherwise they are noise.
  hunk.mixed ??= new Set(hunk.lines.filter((l) => !(l[2] & 1)).map((l) => l[2] & 2)).size > 1;
  return hunk;
}

const SIGN = { ' ': ' ', '+': '+', '-': '−' };
const KIND = { ' ': '', '+': ' add', '-': ' del' };

function codeCell(hunk, i, marks) {
  const [type, , flags] = hunk.lines[i];
  const cell = h('td', { class: `t${KIND[type]}`, 'data-s': SIGN[type] });
  for (const [kind, text, changed] of mark(hunk.tokens[i], marks?.get(i))) {
    const cls = kind === 'n' ? 'num' : kind;
    const inner = cls ? h('span', { class: cls }, text) : text;
    cell.append(changed ? h('mark', null, inner) : inner);
  }
  if (flags & 4) cell.append(h('span', { class: 'end' }, ' … line cut, too long to show'));
  if (hunk.mixed && !(flags & 1)) cell.append(h('span', { class: 'end' }, flags & 2 ? ' CRLF' : ' LF'));
  if (flags & 1) cell.append(h('span', { class: 'end' }, ' no newline at end of file'));
  return cell;
}

const numberCell = (hunk, i, which) => h('td', { class: `n${KIND[hunk.lines[i][0]]}`, 'data-n': hunk.numbers[i][which], title: 'Comment on this line, or drag over several' });

function rowsAfter(unit, i, columns) {
  const notes = unit.comments.filter((c) => c.place?.to === i).map(drawComment);
  if (composer && composer.target.path === unit.file.path) {
    const place = composerPlace(unit.file);
    if (place && place.hunk === unit.h && place.to === i) notes.push(composer.node);
  }
  return notes.map((n) => h('tr', null, h('td', { colspan: columns }, n)));
}

function drawUnified(unit) {
  const hunk = prepare(unit);
  const rows = [];
  for (let i = unit.from; i <= unit.to; i += 1) {
    const run = hunk.runs.find((r) => i >= r.from && i <= r.to);
    rows.push(h('tr', { 'data-i': i }, numberCell(hunk, i, 0), numberCell(hunk, i, 1), codeCell(hunk, i, run && hunk.compared.get(run).marks)), ...rowsAfter(unit, i, 3));
  }
  return codeTable('code', unit, rows);
}

function drawSplit(unit) {
  const hunk = prepare(unit);
  const rows = [];
  const half = (i, which, marks) => (i === undefined ? [h('td', { class: 'n none' }), h('td', { class: 't none' })]
    : [h('td', { class: `n${KIND[hunk.lines[i][0]]}`, 'data-n': hunk.numbers[i][which], 'data-i': i, title: 'Comment on this line, or drag over several' }), codeCell(hunk, i, marks)]);
  const row = (a, b, marks) => {
    rows.push(h('tr', { 'data-i': b ?? a }, half(a, 0, marks), half(b, 1, marks)));
    for (const i of new Set([a, b])) if (i !== undefined) rows.push(...rowsAfter(unit, i, 4));
  };
  for (let i = unit.from; i <= unit.to; i += 1) {
    const run = hunk.runs.find((r) => r.from === i);
    if (!run) { row(i, i); continue; }
    const { removed, added, pairs, marks } = hunk.compared.get(run);
    let a = 0;
    let b = 0;
    // Between two pairs the leftover lines sit next to each other, old on the left, new on the right.
    for (const [pa, pb] of [...pairs, [undefined, undefined]]) {
      const endA = pa === undefined ? removed.length : removed.indexOf(pa);
      const endB = pb === undefined ? added.length : added.indexOf(pb);
      while (a < endA || b < endB) row(a < endA ? removed[a++] : undefined, b < endB ? added[b++] : undefined, marks);
      if (pa !== undefined) { row(pa, pb, marks); a += 1; b += 1; }
    }
    i = run.to;
  }
  return codeTable('code split', unit, rows);
}

/** Line numbers take a click or a drag to choose lines for a comment. */
function codeTable(cls, unit, rows) {
  const lineOf = (event) => {
    const cell = event.target.closest('td');
    const i = cell?.dataset.i ?? cell?.closest('tr')?.dataset.i;
    return i === undefined ? null : Number(i);
  };
  let start = null;
  const paint = (end) => {
    const [from, to] = [Math.min(start, end), Math.max(start, end)];
    for (const cell of table.querySelectorAll('.n')) {
      const i = Number(cell.dataset.i ?? cell.closest('tr').dataset.i);
      cell.classList.toggle('picked', i >= from && i <= to);
    }
  };
  const table = h('table', {
    class: cls,
    onmousedown: (event) => {
      if (event.button !== 0 || !event.target.closest('.n[data-n]')) return;
      event.preventDefault();
      start = lineOf(event);
      paint(start);
      const stop = (up) => {
        const end = table.contains(up.target) ? lineOf(up) ?? start : start;
        composeLines(unit, Math.min(start, end), Math.max(start, end));
        for (const cell of table.querySelectorAll('.picked')) cell.classList.remove('picked');
        start = null;
      };
      document.addEventListener('mouseup', stop, { once: true });
    },
    onmouseover: (event) => { if (start !== null && lineOf(event) !== null) paint(lineOf(event)); },
  }, h('tbody', null, rows));
  return table;
}

// ---------------------------------------------------------------- moving around

const unitNode = (id) => [...main.querySelectorAll('.unit')].find((n) => n.dataset.id === id);
const currentUnit = () => units.find((u) => u.id === current);

function markCurrent() {
  for (const node of main.querySelectorAll('.unit.current')) if (node.dataset.id !== current) node.classList.remove('current');
  unitNode(current)?.classList.add('current');
}

function onScreen(node) {
  const box = node.getBoundingClientRect();
  return box.bottom > 80 && box.top < innerHeight - 24;
}

function select(id, { scroll = false, focus = true } = {}) {
  const fileBefore = currentUnit()?.file.path;
  current = id;
  markCurrent();
  const node = unitNode(id);
  if (!node) return;
  if (focus) node.focus({ preventScroll: true });
  if (scroll) press.watch(() => reveal(node));
  if (currentUnit().file.path !== fileBefore) drawSide();
  side.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
}

function reveal(node) {
  const header = node.closest('.file').querySelector('header').offsetHeight;
  const box = node.getBoundingClientRect();
  const room = innerHeight - header;
  if (box.top >= header && box.bottom <= innerHeight) return;
  // A change that fits goes to the upper third, a longer one starts right under the file name.
  scrollBy(0, box.top - header - Math.max(0, Math.min((room - box.height) / 3, room / 3)));
}

function step(direction, test = () => true) {
  const node = unitNode(current);
  let at = units.findIndex((u) => u.id === current);
  // After scrolling with the mouse, continue from what is on screen and not from far away.
  if (node && !onScreen(node)) {
    const visible = units.findIndex((u) => { const n = unitNode(u.id); return n && onScreen(n); });
    if (visible !== -1) at = visible - direction;
  }
  for (let i = at + direction; i >= 0 && i < units.length; i += direction) {
    if (test(units[i], units[at])) return select(units[i].id, { scroll: true });
  }
}

const nextFile = (direction) => {
  const here = data.files.findIndex((f) => f.path === currentUnit()?.file.path);
  const file = data.files[here + direction];
  if (file) select(units.find((u) => u.file === file).id, { scroll: true });
};

/** The change to go to after this one is dealt with. */
function following(unit) {
  const at = units.findIndex((u) => u.id === unit.id);
  const open = (u) => !u.reviewed && u.id !== unit.id;
  return (units.slice(at + 1).find(open) ?? units.find(open) ?? units[at])?.id;
}

// ---------------------------------------------------------------- actions

let busy = false;
let idle = Promise.resolve();
/** One action at a time; errors are shown, never swallowed. */
async function run(action, { wait = false } = {}) {
  // A key pressed too early is dropped, because by then it would act on another change. A click names its target and waits.
  if (busy && !wait) return;
  while (busy) await idle;
  busy = true;
  let done;
  idle = new Promise((resolve) => { done = resolve; });
  try { await action(); } catch (error) {
    if (error.stale) await refresh().catch(() => {});
    toast(error instanceof TypeError ? 'diffdesk does not answer. Is it still running in the terminal?' : error.message);
  } finally { busy = false; done(); }
}

/** After a click the page stays where it is; the next change is shown only to keyboard users. */
const byMouse = (event) => Boolean(event?.detail);

/** Shown at once and saved in the background, so that going through many changes never waits for git. */
function keep(keys, kept, next, event) {
  const now = new Set(data.kept);
  for (const key of keys) if (kept) now.add(key); else now.delete(key);
  data.kept = [...now];
  draw();
  if (next) select(next, { scroll: !byMouse(event) });
  inBackground(api('keep', { keys, kept }));
}
const inBackground = (promise) => promise.catch((error) => { data.version = null; run(() => { throw error; }); });

function keepUnit(unit, event) {
  folds.delete(unit.id);
  keep(unit.keys, !unit.kept, unit.kept ? unit.id : following(unit), event);
}

const keysOf = (list) => list.flatMap((u) => u.keys);
function keepFile(file, event) {
  const own = units.filter((u) => u.file.path === file.path);
  const kept = own.some((u) => !u.kept);
  keep(keysOf(own), kept, kept ? following(own.at(-1)) : own[0].id, event);
}

function keepAll() {
  const open = units.filter((u) => !u.reviewed);
  const keys = keysOf(open);
  keep(keys, true);
  toast(`Kept ${plural(open.length, 'change')}.`, ['Take that back', null, () => keep(keys, false)]);
}

const undoUnit = (unit, event) => (unit.whole ? undoFile(unit.file, event) : undoKeys(unit, unit.keys, event));
const undoFile = (file, event) => undoKeys(units.filter((u) => u.file.path === file.path).at(-1), null, event);

/** `asked` is what the user saw. An earlier undo may have finished since, so it is looked up again and must still be the same. */
function undoKeys(asked, keys, event) {
  if (asked.file.reason) return toast(asked.file.reason);
  const { path } = asked.file;
  const seen = new Set(keysOf(units.filter((u) => u.file.path === path)));
  const before = undone;
  return run(async () => {
    const own = units.filter((u) => u.file.path === path);
    const unit = keys ? own.find((u) => u.id === asked.id) : own.at(-1);
    if (!unit && before !== undone) return; // an impatient second click on a change that is already gone
    const same = unit && (keys ? unit.keys.join() === keys.join() : keysOf(own).every((k) => seen.has(k)));
    if (!same) return toast('This changed after your click. Nothing was undone.');
    const { file } = unit;
    const next = following(unit);
    await api('undo', { path, rev: file.rev, keys });
    undone += 1;
    await refresh();
    select(units.some((u) => u.id === next) ? next : current, { scroll: !byMouse(event) });
    const place = path + (keys && unit.line && file.status === 'M' ? `:${unit.line}` : '');
    toast(file.status === 'A' ? `Deleted ${place}.` : `Undone in ${place}.`, ['Restore', 'z', restoreLast]);
  }, { wait: byMouse(event) });
}
let undone = 0;

const restoreEntry = (id, force = false) => run(async () => {
  try {
    const entry = data.history.find((e) => e.id === id);
    const { saved } = await api('restore', { id, force });
    await refresh();
    const distance = (u) => Math.abs((u.line ?? 0) - (entry?.line ?? 0));
    const back = units.filter((u) => u.file.path === entry?.path).sort((a, b) => distance(a) - distance(b))[0];
    if (back) select(back.id, { scroll: true });
    toast(saved ? 'Restored. The version it replaced is in the list of undone changes.' : 'Restored.');
  } catch (error) {
    if (!error.canForce) throw error;
    openDialog('The file changed after the undo', h('p', null, error.message), h('div', { class: 'row' },
      h('button', { class: 'plain', autofocus: true, onclick: () => dialog.close() }, 'Leave it as it is'),
      h('button', { class: 'plain', onclick: () => { dialog.close(); restoreEntry(id, true); } }, 'Restore, and keep a backup of the newer version')));
  }
});

function restoreLast() {
  const last = data.history.find((e) => !e.restored && e.kind !== 'replaced');
  return last ? restoreEntry(last.id) : toast('There is nothing to restore.');
}

async function toggleFold(unit, event) {
  if (unit.whole) {
    if (!unit.file.large || unit.file.hunks.length) return;
    return run(async () => { loaded.set(unit.file.path, await api(`file?path=${encodeURIComponent(unit.file.path)}`)); data.version = null; await refresh(); });
  }
  folds.set(unit.id, !isFolded(unit));
  draw();
  select(unit.id, { scroll: !byMouse(event) });
}

function toggleSplit(unit, event) {
  if (unit.whole || unit.hunk.runs.length < 2) return;
  const key = unit.hunk.runs[0].key;
  if (split.has(key)) split.delete(key); else split.add(key);
  current = unit.apart ? key : `${key}/part`;
  draw();
  select(current, { scroll: !byMouse(event) });
}

const setPref = (pref) => { Object.assign(data.prefs, pref); draw(); inBackground(api('prefs', pref)); };
const toggleView = () => setPref({ view: viewIsSplit() ? 'unified' : 'split' });
const toggleWrap = () => setPref({ wrap: !wraps() });

// ---------------------------------------------------------------- comments

function commentOnUnit(unit) {
  if (unit.whole) return compose({ path: unit.file.path, quote: [], side: 'new', start: null, end: null });
  const chosen = selectedLines(unit);
  return composeLines(unit, ...(chosen ?? [unit.runs[0].from, unit.runs.at(-1).to]));
}

/** Text selected with the mouse inside a change narrows the comment to those lines. */
function selectedLines(unit) {
  const selection = getSelection();
  const node = unitNode(unit.id);
  if (selection.isCollapsed || !selection.rangeCount || !node?.contains(selection.anchorNode) || !node.contains(selection.focusNode)) return null;
  const rows = [...node.querySelectorAll('tr[data-i]')].filter((r) => selection.containsNode(r, true)).map((r) => Number(r.dataset.i));
  return rows.length ? [Math.min(...rows), Math.max(...rows)] : null;
}

function composeLines(unit, from, to) {
  const quote = unit.hunk.lines.slice(from, to + 1).map(([type, text]) => [type, text]);
  compose({ path: unit.file.path, quote, ...rangeOf(unit.hunk, from, to) });
}

let serial = 0;
function compose(target) {
  if (composer?.input.value.trim() && composer.input.value !== (composer.target.body ?? '')) {
    composer.input.focus();
    return toast('Finish or cancel the comment you are writing first.');
  }
  const lines = target.quote.length > 1 ? `the ${target.quote.length} lines above` : target.quote.length ? 'the line above' : target.path;
  const input = h('textarea', { id: 'comment', onkeydown: (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); saveComment(); }
    if (event.key === 'Escape') { event.preventDefault(); if (input.value.trim() && input.value !== (target.body ?? '')) toast('Your text is still here. Press Cancel to drop it.'); else closeComposer(); }
  } });
  input.value = target.body ?? '';
  const node = h('div', { class: 'composer' }, h('label', { for: 'comment' }, `Comment for the agent on ${lines}`), input,
    h('div', { class: 'row' }, h('button', { class: 'solid', onclick: saveComment }, 'Save comment'), h('button', { class: 'plain', onclick: closeComposer }, 'Cancel'), h('span', { class: 'muted' }, 'Ctrl+Enter saves')));
  composer = { target, node, input, serial: serial += 1 };
  draw();
  input.focus({ preventScroll: true });
  const box = node.getBoundingClientRect();
  if (box.bottom > innerHeight || box.top < 80) press.watch(() => node.scrollIntoView({ block: 'center' }));
}

function closeComposer() {
  composer = null;
  draw();
  if (current) select(current);
}

const saveComment = () => run(async () => {
  if (!composer.input.value.trim()) return closeComposer();
  await api('comment', { ...composer.target, body: composer.input.value });
  closeComposer();
  await refresh();
});

// ---------------------------------------------------------------- dialogs

function openDialog(title, ...content) {
  dialog.replaceChildren(h('h2', { id: 'dialog-title' }, title), ...content);
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  if (!dialog.open) dialog.showModal();
}
dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
dialog.addEventListener('close', () => { if (current && !composer) unitNode(current)?.focus({ preventScroll: true }); });

const clearReview = () => run(async () => {
  dialog.close();
  await api('clear', {});
  await refresh();
  toast('Comments cleared.', ['Put back', null, () => run(async () => { await api('put-back', {}); await refresh(); })]);
});

const showPrompt = () => run(async () => {
  if (composer?.input.value.trim()) { composer.input.focus(); return toast('Save or cancel the comment you are writing first.'); }
  const { text } = await api('prompt');
  if (!text && !data.wait) return toast('Nothing to hand over yet. Comment on a change (c) or undo one (u).');
  const area = h('textarea', { readonly: true, 'aria-label': 'Review text' });
  area.value = text || 'No comments. The agent will be told that the review is finished.';
  const copy = h('button', { class: data.wait ? 'plain' : 'solid', autofocus: !data.wait, onclick: async () => {
    try { await navigator.clipboard.writeText(text); } catch { area.select(); copy.textContent = 'Press Ctrl+C now'; return; }
    copy.textContent = 'Copied';
  } }, 'Copy');
  openDialog('Review for the agent', area, h('div', { class: 'row' },
    data.wait && h('button', { class: 'solid', autofocus: true, onclick: finish }, 'Send to the agent'),
    text && copy,
    text && h('button', { class: 'plain', onclick: () => run(async () => { const { file } = await api('save', {}); dialog.close(); toast(`Saved to ${file}`); }) }, 'Save to file'),
    text && !data.wait && h('button', { class: 'plain', onclick: clearReview, title: 'Do this after you gave the text to the agent' }, 'Clear comments'),
    h('button', { class: 'plain', onclick: () => dialog.close() }, 'Close')));
});

let finished = false;
const finish = () => run(async () => {
  await api('finish', {});
  finished = true;
  dialog.close();
  side.replaceChildren();
  main.replaceChildren(h('div', { class: 'empty' }, h('strong', null, 'Your review was sent.'), h('p', { class: 'muted' }, 'You can close this page.')));
});

function showHistory() {
  const rows = data.history.map((e) => h('li', null,
    h('span', null, e.path, e.line && e.kind === 'change' ? `:${e.line}` : '', h('div', { class: 'muted' }, `${new Date(e.time).toLocaleString()} · ${{ change: plural(e.total, 'line'), file: 'whole file', replaced: 'version replaced by a restore' }[e.kind]}`)),
    e.restored ? h('span', { class: 'muted' }, 'restored') : h('button', { class: 'plain', onclick: () => { dialog.close(); restoreEntry(e.id); } }, 'Restore')));
  openDialog('Undone changes', rows.length ? h('ul', null, rows) : h('p', null, 'Nothing was undone yet.'),
    h('p', { class: 'muted' }, 'Restoring an earlier undo also restores later ones in the same file. Backups are kept for 30 days in .git/diffdesk/backups.'),
    h('div', { class: 'row' }, h('button', { class: 'plain', autofocus: true, onclick: () => dialog.close() }, 'Close')));
}

const KEYS = [
  ['j  k', 'next, previous change'], [']  [', 'next, previous file'], ['n', 'next change you have not reviewed'],
  ['a', 'keep: mark as reviewed (again: not reviewed)'], ['u', 'undo: take the change out of the file'], ['z', 'restore the last undo'],
  ['c', 'comment; select text or drag over line numbers for certain lines'], ['s', 'split into smaller changes, or join them'], ['o', 'show or fold'],
  ['A  U', 'keep or undo the whole file'], ['p', 'review text for the agent'], ['h', 'list of undone changes'], ['v', 'side by side'], ['w', 'wrap long lines'], ['?', 'this list'],
];
const showHelp = () => openDialog('Keys', h('dl', null, KEYS.map(([key, text]) => [h('dt', null, key), h('dd', null, text)])),
  h('div', { class: 'row' }, h('button', { class: 'plain', autofocus: true, onclick: () => dialog.close() }, 'Close')));

let toastTimer;
function toast(text, action) {
  clearTimeout(toastTimer);
  press.watch(() => showToast(text, action));
}

function showToast(text, action) {
  const button = action && h('button', { onclick: (event) => {
    const shown = event.currentTarget.parentElement;
    action[2]();
    shown.remove(); // after the action, so that the page is not anchored to what lies beneath
  } }, action[0], action[1] && h('kbd', null, ` ${action[1]}`));
  $('toast').replaceChildren(h('div', null, h('span', null, text), button));
  const hide = () => {
    if (press.down || $('toast').matches(':hover')) toastTimer = setTimeout(hide, 1000);
    else press.watch(() => $('toast').replaceChildren());
  };
  toastTimer = setTimeout(hide, action ? 12000 : 7000);
}

// ---------------------------------------------------------------- keys

/** Letters by their place on the keyboard when the layout is not Latin, so that the keys work in Russian or Greek too. */
function keyOf(event) {
  if (event.key.length !== 1 || event.key.charCodeAt(0) < 128) return event.key;
  const letter = /^Key([A-Z])$/.exec(event.code)?.[1];
  if (letter) return event.shiftKey ? letter : letter.toLowerCase();
  return { BracketLeft: '[', BracketRight: ']' }[event.code] ?? event.key;
}

/** Keys that change something act only on what the user can see. */
const onCurrent = (action) => () => {
  const unit = currentUnit();
  if (!unit) return;
  const node = unitNode(unit.id);
  if (!onScreen(node)) { select(unit.id, { scroll: true }); return toast('This is the selected change. Press the key again to use it.'); }
  action(unit);
};

const COMMANDS = {
  j: () => step(1), k: () => step(-1), ']': () => nextFile(1), '[': () => nextFile(-1), n: () => step(1, (u) => !u.reviewed),
  a: onCurrent(keepUnit), u: onCurrent(undoUnit), c: onCurrent(commentOnUnit), s: onCurrent(toggleSplit), o: onCurrent(toggleFold),
  A: onCurrent((u) => keepFile(u.file)), U: onCurrent((u) => undoFile(u.file)),
  z: restoreLast, p: showPrompt, h: showHistory, v: toggleView, w: toggleWrap, '?': showHelp,
};

document.addEventListener('keydown', (event) => {
  usesMouse = false;
  if (press.down) press.release();
  if (!data || finished || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || dialog.open) return;
  if (event.target.closest('textarea, input')) return;
  const command = COMMANDS[keyOf(event)];
  if (!command || (event.repeat && !['j', 'k', 'n', '[', ']'].includes(keyOf(event)))) return;
  event.preventDefault();
  command();
});

// ---------------------------------------------------------------- staying up to date

async function refresh() {
  const before = pending ? -1 : writes;
  const next = await api(`state?v=${data?.version ?? ''}`);
  // Nothing may be redrawn while a mouse button is down, or the click would be lost or hit something else.
  await press.released();
  // An answer from before the user's latest action would show the old state again.
  if (next.same || before !== writes) return;
  accept(next);
  draw();
}

let timer;
async function poll() {
  clearTimeout(timer);
  if (finished) return;
  let pause = 2000;
  if (!document.hidden && !busy) {
    const start = performance.now();
    try {
      await refresh();
      $('offline')?.remove();
      // In a big repository git needs longer, so ask less often.
      pause = Math.max(2000, 6 * (performance.now() - start));
    } catch (error) {
      const gone = error instanceof TypeError;
      await press.released();
      if (!$('offline')) main.prepend(h('div', { id: 'offline', class: 'notice', role: 'alert' }));
      $('offline').textContent = gone ? 'diffdesk has stopped. Your comments are saved. Start it again in the terminal and open the new address.' : error.message;
      pause = 4000;
    }
  }
  timer = setTimeout(poll, pause);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
poll();
