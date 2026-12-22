import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { highlight, languageOf, tokenize } from '../src/ui/highlight.js';
import { changedWords, mark, pairLines } from '../src/ui/words.js';
import { locate, rangeOf } from '../src/ui/locate.js';
import { createPress } from '../src/ui/press.js';
import { buildPrompt } from '../src/prompt.js';
import { random } from './helpers.js';

const kinds = (text, lang) => tokenize(text, lang).tokens.filter(([k]) => k).map(([k, t]) => k + t);

test('highlighting and marking never lose or change text', () => {
  const rng = random(3);
  const bits = ['"', "'", '`', '/*', '*/', '//', '#', '<!--', '-->', '<a b="c">', '\\', ' ', '\t', 'const', 'имя', '12.5', '${', '}', '"""', ':', '- ', '\u{1f600}', '@x', '--'];
  for (const name of ['a.js', 'a.py', 'a.css', 'a.html', 'a.json', 'a.yml', 'a.sql', 'a.rs', 'a.go', 'a.sh', 'a.md', 'Dockerfile']) {
    for (let i = 0; i < 150; i += 1) {
      const make = () => Array.from({ length: rng.int(9) }, () => rng.pick(bits)).join('');
      const lines = [[' ', make()], ['-', make()], ['+', make()], [' ', make()]];
      const tokens = highlight(lines, languageOf(name));
      const [old, now] = changedWords(lines[1][1], lines[2][1]);
      assert.equal(mark(tokens[1], old).map((t) => t[1]).join(''), lines[1][1]);
      assert.equal(mark(tokens[2], now).map((t) => t[1]).join(''), lines[2][1]);
      assert.equal(tokens[3].map((t) => t[1]).join(''), lines[3][1]);
      const cut = (text, ranges) => ranges.reduceRight((s, [a, b]) => s.slice(0, a) + s.slice(b), text);
      // What is left outside the marks is common to both sides (up to white space joined into a mark).
      assert.equal(cut(lines[1][1], old).replace(/\s/g, ''), cut(lines[2][1], now).replace(/\s/g, ''));
    }
  }
});

test('highlighting reads strings, comments and state across lines', () => {
  assert.deepEqual(kinds('const url = "http://x"; // note', 'js'), ['kconst', 's"http://x"', 'c// note']);
  assert.deepEqual(kinds("fn f<'a>(x: &'a str)", 'rust'), ['kfn']);
  assert.deepEqual(kinds('a.default = 1', 'js'), ['n1']);
  assert.deepEqual(kinds('echo a#b # c', 'shell'), ['kecho', 'c# c']);
  const tokens = highlight([[' ', '/* a'], ['-', 'old */ let x'], ['+', 'still a comment'], [' ', 'end */ let y']], 'js');
  assert.deepEqual(tokens.map((t) => t.map(([k]) => k).join('')), ['c', 'ck', 'c', 'ck']);
});

test('changed words and pairs', () => {
  const [old, now] = changedWords('  if (a < b) return;', '  if (a <= b) return;');
  assert.deepEqual([old, now], [[], [[9, 10]]]);
  assert.deepEqual(pairLines(['foo(a, b);', 'bar(c);'], ['// new line here', 'foo(a, x);', 'bar(d, c);']), [[0, 1], [1, 2]]);
  assert.deepEqual(pairLines(['uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f54 # v6'], ['uses: actions/checkout@3d3c42e5aac5ba805825da76410c1812 # v7']), [[0, 0]]);
  assert.deepEqual(pairLines(['alpha beta'], ['something else entirely']), []);
});

const hunk = { oldStart: 10, newStart: 10, lines: [[' ', 'a'], ['-', 'b'], ['+', 'B'], [' ', 'c'], ['+', 'B']] };

test('comments are found again after the lines moved', () => {
  const comment = { quote: [['+', 'B']], start: 13 };
  assert.deepEqual(locate(comment, [hunk]), { hunk: 0, from: 4, to: 4 });
  assert.deepEqual(locate({ ...comment, start: 11 }, [hunk]), { hunk: 0, from: 2, to: 2 });
  assert.equal(locate({ quote: [['+', 'gone']], start: 1 }, [hunk]), null);
  assert.deepEqual(rangeOf(hunk, 1, 1), { side: 'old', start: 11, end: 11 });
  assert.deepEqual(rangeOf(hunk, 1, 3), { side: 'new', start: 11, end: 12 });
});

test('the text for the agent', () => {
  const files = [{ path: 'src/a.js', hunks: [hunk] }];
  const text = buildPrompt({
    files,
    comments: [
      { path: 'src/a.js', quote: [['-', 'b'], ['+', 'B']], start: 99, end: 99, side: 'new', body: 'Why?' },
      { path: 'src/a.js', quote: [['+', 'x ```` y']], start: 5, end: 5, side: 'new', body: 'Old one' },
      { path: 'gone.js', quote: [], start: null, end: null, side: 'new', body: 'File comment' },
    ],
    undone: [{ kind: 'change', path: 'src/b.js', quote: { status: 'M', oldPath: null, line: 7, total: 1, lines: [['+', 'evil()']] } },
      { kind: 'file', path: 'c.js', quote: { status: 'A', oldPath: null, line: 1, total: 1, lines: [['+', 'c']] } }],
  });
  assert.match(text, /^I reviewed your changes\. Please address these 3 comments\./);
  assert.match(text, /1\. src\/a\.js:11\n```diff\n-b\n\+B\n```\nWhy\?/);
  assert.match(text, /2\. src\/a\.js:5 \(this code has changed since I commented\)\n`````diff\n\+x ```` y\n`````\nOld one/);
  assert.match(text, /3\. gone\.js\nFile comment/);
  assert.match(text, /Do not bring them back unless I ask\..*\n\n- src\/b\.js:7\n```diff\n\+evil\(\)\n```\n\n- c\.js \(new file, deleted again\)\n$/s);
  assert.equal(buildPrompt({ files, comments: [], undone: [] }), '');
});

test('page: no HTML from strings, no outside requests', () => {
  const read = (name) => readFileSync(new URL(`../src/ui/${name}`, import.meta.url), 'utf8');
  for (const name of ['app.js', 'highlight.js', 'words.js', 'locate.js', 'press.js']) assert.doesNotMatch(read(name), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|https?:/);
  assert.doesNotMatch(read('index.html') + read('style.css'), /https?:|url\(|style=|onclick/);
});

test('page: text colours reach 4.5:1 on every background they appear on, light and dark', () => {
  const css = readFileSync(new URL('../src/ui/style.css', import.meta.url), 'utf8');
  const block = (from) => Object.fromEntries([...css.slice(from, css.indexOf('}', from)).matchAll(/--([\w-]+): (#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  assert.ok(Math.abs(ratio('#777777', '#ffffff') - 4.48) < 0.01);
  const code = ['bg', 'add', 'del', 'add-word', 'del-word'];
  const pairs = [
    ...['ink', 'keyword', 'string', 'number', 'comment'].flatMap((c) => code.map((b) => [c, b])),
    ...['bg', 'panel', 'rule', 'add', 'del', 'note'].map((b) => ['muted', b]), ...['bg', 'panel', 'rule', 'add', 'del'].map((b) => ['warn', b]),
    ['add-ink', 'panel'], ['add-ink', 'bg'], ['add-ink', 'add'], ['add-ink', 'rule'], ['del-ink', 'panel'], ['del-ink', 'bg'], ['del-ink', 'del'], ['del-ink', 'rule'], ['ink', 'panel'], ['ink', 'note'], ['ink', 'rule'],
  ];
  const themes = { light: block(css.indexOf(':root')), dark: block(css.indexOf(':root', css.indexOf('prefers-color-scheme: dark'))) };
  const low = Object.entries(themes).flatMap(([name, c]) => [
    ...pairs.filter(([a, b]) => ratio(c[a], c[b]) < 4.5).map(([a, b]) => `${name}: ${a} on ${b} ${ratio(c[a], c[b]).toFixed(2)}`),
    ...['focus', 'control', 'note-rule'].filter((a) => a !== 'note-rule' && ratio(c[a], c.bg) < 3).map((a) => `${name}: ${a}`),
  ]);
  assert.deepEqual(low, []);
});

test('page: selecting, hovering or focusing never changes the size or place of anything', () => {
  const css = readFileSync(new URL('../src/ui/style.css', import.meta.url), 'utf8').replace(/\/\*.*?\*\//gs, '');
  const harmless = /^(color|background|border-color|border-left-color|outline|outline-offset|visibility|opacity|cursor|text-decoration(-[a-z]+)?|text-underline-offset)$/;
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => /\.current|\.reviewed|\.picked|:hover|:focus|:active|:disabled|aria-(pressed|current)/.test(selector));
  assert.ok(found.length > 10);
  for (const [, selector, body] of found) {
    for (const property of body.split(';').map((d) => d.split(':')[0].trim()).filter(Boolean)) assert.match(property, harmless, `${selector.trim()} { ${property} }`);
  }
});

test('mouse guard: a button that slid under a resting pointer does not react at once', () => {
  let time = 0;
  let under = 'a|undo';
  const press = createPress({ spot: () => under, now: () => time });
  press.move(100, 100);
  press.watch(() => {});
  assert.equal(press.press(100, 100), true, 'nothing moved');
  press.release();
  press.watch(() => { under = 'b|undo'; });
  time = 300;
  assert.equal(press.press(102, 100), false, 'another undo is there now');
  press.release();
  assert.equal(press.press(140, 100), true, 'the user aimed again');
  press.release();
  press.watch(() => { under = 'c|undo'; });
  time = 1100;
  assert.equal(press.press(140, 100), true, 'there was time to look');
});

test('mouse guard: redraws wait for the release and its click', async () => {
  const later = [];
  const press = createPress({ spot: () => '', now: () => 0, later: (f) => later.push(f) });
  const log = [];
  await press.released().then(() => log.push('free'));
  press.press(1, 1);
  const waiting = press.released().then(() => log.push('redraw'));
  press.release();
  await Promise.resolve();
  log.push('click');
  later.shift()();
  await waiting;
  assert.deepEqual(log, ['free', 'click', 'redraw']);
});
