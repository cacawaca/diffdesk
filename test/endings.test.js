import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Refused, undo } from '../src/actions.js';
import { revertRuns } from '../src/patch.js';
import { edit, lines, makeRepo, random, text } from './helpers.js';

test('random edits: every single undo equals what `git apply -R` does with the same piece', async (t) => {
  const rng = random(7);
  const vocabulary = ['a', 'b', '', '}', '  x', 'long line of text', '-- sql', '++ inc', '\\ slash', '@@ -1 +1 @@', 'diff --git a/x b/x', 'cr\r'];
  const make = (n) => Array.from({ length: n }, () => rng.pick(vocabulary));
  const end = () => (rng.next() < 0.3 ? '' : '\n');
  const old = {};
  const now = {};
  for (let i = 0; i < 80; i += 1) {
    const before = make(rng.int(40) + 1);
    old[`f${i}`] = before.join('\n') + end();
    now[`f${i}`] = before.flatMap((l) => (rng.next() < 0.2 ? make(rng.int(3)) : [l])).join('\n') + end();
  }
  const r = await makeRepo(t, old);
  for (const [name, data] of Object.entries(now)) r.write(name, data);

  let patch = '';
  const results = new Map();
  for (const file of (await r.snap()).files) {
    assert.equal(file.status, 'M');
    const all = file.hunks.flatMap((h) => h.runs.map((run) => ({ h, run })));
    const { h, run } = rng.pick(all);
    const part = h.lines.slice(run.from, run.to + 1);
    const count = (type) => part.filter((l) => l.type === type).length;
    const range = (n) => `${n ? run.newStart : run.newStart - 1},${n}`;
    patch += `--- a/${file.path}\n+++ b/${file.path}\n@@ -${range(count('-'))} +${range(count('+'))} @@\n`;
    for (const line of part) patch += `${line.type}${line.bytes}${line.eol ? '' : '\n\\ No newline at end of file\n'}`;
    const blob = Buffer.from(old[file.path]);
    const revert = (chosen) => revertRuns({ disk: Buffer.from(now[file.path]), blob, checkout: blob, hunks: file.hunks, chosen: new Set(chosen) });
    results.set(file.path, revert([run]));
    assert.deepEqual(revert(all.map((a) => a.run)), blob);
  }
  assert.ok(results.size > 60);
  execFileSync('git', ['apply', '-R', '--unidiff-zero', '--whitespace=nowarn'], { cwd: r.root, input: patch });
  for (const [name, bytes] of results) assert.deepEqual(bytes, r.read(name) ?? Buffer.alloc(0), name);
});

for (const [name, autocrlf, attributes, storedCRLF] of [
  ['autocrlf=true', 'true', '', false], ['autocrlf=false, CRLF in the repository', 'false', '', true],
  ['autocrlf=input', 'input', '', false], ['eol=crlf attribute', 'false', '*.txt text eol=crlf\n', false],
]) {
  test(`CRLF file, ${name}: undone lines keep CRLF`, async (t) => {
    const old = lines(40, '\r\n');
    const r = await makeRepo(t, { '.gitattributes': attributes, 'a.txt': text(old) }, { 'core.autocrlf': autocrlf });
    assert.equal(r.git('cat-file', 'blob', 'HEAD:a.txt').includes('\r\n'), storedCRLF);
    const now = edit(old, { 2: 'two\r\n', 20: '', 38: 'line 38\r\nnew\r\n' });
    r.write('a.txt', text(now));
    await r.undo('a.txt', 1);
    assert.equal(r.read('a.txt').toString(), text(edit(old, { 2: 'two\r\n', 38: 'line 38\r\nnew\r\n' })));
    await r.undo('a.txt', 0);
    await r.undo('a.txt', 0);
    assert.equal(r.read('a.txt').toString(), text(old));
  });
}

test('autocrlf=true and an agent that wrote LF: undone lines follow the file, git sees no change', async (t) => {
  const old = lines(30, '\r\n');
  const r = await makeRepo(t, { 'a.txt': text(old) }, { 'core.autocrlf': 'true' });
  r.write('a.txt', text(edit(lines(30), { 3: 'three\n', 20: '' })));
  await r.undo('a.txt', 1);
  await r.undo('a.txt', 0);
  assert.equal(r.read('a.txt').toString(), text(lines(30)));
  assert.equal(await r.file('a.txt'), undefined);
});

test('autocrlf=true and mixed endings after an agent added LF lines: other lines stay as they are', async (t) => {
  const old = lines(20, '\r\n');
  const r = await makeRepo(t, { 'a.txt': text(old) }, { 'core.autocrlf': 'true' });
  r.write('a.txt', text(edit(old, { 4: 'four\n', 15: 'line 15\r\nx\n' })));
  await r.undo('a.txt', 0);
  assert.equal(r.read('a.txt').toString(), text(edit(old, { 15: 'line 15\r\nx\n' })));
});

test('autocrlf=false: a change of line endings only is shown, marked quiet and undone', async (t) => {
  const r = await makeRepo(t, { 'a.txt': text(lines(5)) });
  r.write('a.txt', text(lines(5, '\r\n')));
  assert.equal((await r.file('a.txt')).hunks[0].runs[0].quiet, 'eol');
  await r.undo('a.txt', 0);
  assert.equal(r.read('a.txt').toString(), text(lines(5)));
});

test('missing newline at the end of the file', async (t) => {
  const cases = [['a\nb', 'a\nb\n'], ['a\nb\n', 'a\nb'], ['a\nb', 'a\nb\nc'], ['a\nb\nc', 'a'], ['a', ''], ['a\nb', 'x\nb'], ['one', 'two']];
  const r = await makeRepo(t, Object.fromEntries(cases.map(([old], i) => [`f${i}`, old])));
  cases.forEach(([, now], i) => r.write(`f${i}`, now));
  for (const [i, [old]] of cases.entries()) {
    await r.undo(`f${i}`, 0);
    assert.equal(r.read(`f${i}`).toString(), old, JSON.stringify(cases[i]));
  }
  for (const [i, { id }] of (await r.store.backups()).entries()) {
    await r.restore(id);
    assert.equal(r.read(`f${i}`).toString(), cases[i][1], JSON.stringify(cases[i]));
  }
});

test('text that is not UTF-8 is shown decoded and undone byte for byte', async (t) => {
  const old = Buffer.concat([Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 10]), Buffer.from('b\nc\nd\ne\nf\ng\nh\n'), Buffer.from([0xec, 0xe8, 0xf0, 10])]);
  const now = Buffer.concat([Buffer.from([0xcf, 0xee, 0xea, 0xe0, 10]), Buffer.from('b\nc\nd\ne\nf\ng\nh\n'), Buffer.from([0xf1, 0xe2, 0xe5, 0xf2, 10])]);
  const r = await makeRepo(t, { 'cp1251.txt': old });
  r.write('cp1251.txt', now);
  const file = await r.file('cp1251.txt');
  assert.equal(file.encoding, 'windows-1251');
  assert.equal(file.hunks[0].lines[0].text, 'Привет');
  await r.undo('cp1251.txt', 0);
  assert.deepEqual(r.read('cp1251.txt'), Buffer.concat([old.subarray(0, 7), now.subarray(5)]));
  await r.undo('cp1251.txt', 0);
  assert.deepEqual(r.read('cp1251.txt'), old);
});

test('files behind a git filter: single changes are refused, the whole file works', async (t) => {
  const r = await makeRepo(t, { '.gitattributes': '*.txt filter=rot\n' }, {
    'filter.rot.clean': 'tr a-z b-za', 'filter.rot.smudge': 'tr b-za a-z',
  });
  r.write('a.txt', 'abc\nxyz\n'); r.commit();
  r.write('a.txt', 'abc\nchanged\n');
  await assert.rejects(r.undo('a.txt', 0), /undo the whole file/);
  assert.equal(r.read('a.txt').toString(), 'abc\nchanged\n');
  await r.undo('a.txt');
  assert.equal(r.read('a.txt').toString(), 'abc\nxyz\n');
});
