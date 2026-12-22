import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, symlinkSync } from 'node:fs';
import { Refused, undo } from '../src/actions.js';
import { edit, lines, makeRepo, text } from './helpers.js';

const windows = process.platform === 'win32';

test('odd file names: spaces, Cyrillic, emoji, brackets, leading dash, quotes', async (t) => {
  const names = ['имя файла.txt', 'a b/c d.txt', '-rf', '[x]*.js'.replace('*', windows ? '' : '*'), '#100%&;$(x).txt', "it's.txt", 'e\u0301-\u{1f600}.txt', ' b/x', 'a b/x b/x', ...(windows ? [] : ['new\nline', 'tab\t"q"\\', ':(top)x'])];
  const r = await makeRepo(t, Object.fromEntries(names.map((n) => [n, `old ${n}\n`])));
  for (const n of names) r.write(n, 'changed\n');
  r.write('новый файл 1.txt', 'x\n');
  const shown = (await r.snap()).files.map((f) => f.path.normalize());
  assert.deepEqual(shown.toSorted(), [...names, 'новый файл 1.txt'].map((n) => n.normalize()).toSorted());
  for (const { path: n, rev } of (await r.snap()).files) await undo(r.repo, r.store, { path: n, rev, keys: null });
  assert.equal(r.git('status', '--porcelain').toString(), '');
  for (const n of names) assert.equal(r.read(n).toString(), `old ${n}\n`);
  for (const { id } of await r.store.backups()) await r.restore(id);
  for (const n of names) assert.equal(r.read(n).toString(), 'changed\n');
});

test('new files: undo deletes, restore brings the same bytes', async (t) => {
  const r = await makeRepo(t, { x: 'x\n' });
  const bytes = Buffer.from([0xff, 0xfe, 0, 1, 2, 10, 13]);
  r.write('dir/deep/new.bin', bytes);
  r.write('empty', '');
  r.write('staged.txt', 'staged\n');
  r.git('add', 'staged.txt');
  const ids = [];
  for (const n of ['dir/deep/new.bin', 'empty', 'staged.txt']) ids.push((await r.undo(n)).id);
  assert.deepEqual([r.read('dir/deep/new.bin'), r.read('empty'), r.read('staged.txt')], [null, null, null]);
  assert.deepEqual((await r.snap()).stagedOnly, ['staged.txt']);
  for (const id of ids) await r.restore(id);
  assert.deepEqual(r.read('dir/deep/new.bin'), bytes);
  assert.equal(r.read('empty').length, 0);
  assert.equal(r.read('staged.txt').toString(), 'staged\n');
});

test('deleted files come back, with folder and conversion; restore deletes them again', async (t) => {
  const r = await makeRepo(t, { 'src/a.txt': 'a\r\nb\r\n', 'b.bin': Buffer.from([0, 13, 10, 255]) }, { 'core.autocrlf': 'true' });
  r.remove('src');
  r.git('rm', '-q', 'b.bin');
  const { id } = await r.undo('src/a.txt', 0);
  await r.undo('b.bin');
  assert.equal(r.read('src/a.txt').toString(), 'a\r\nb\r\n');
  assert.deepEqual(r.read('b.bin'), Buffer.from([0, 13, 10, 255]));
  assert.deepEqual((await r.snap()).stagedOnly, ['b.bin']); // `git commit` would still delete it
  await r.restore(id);
  assert.equal(r.read('src/a.txt'), null);
});

test('binary files are undone as a whole', async (t) => {
  const r = await makeRepo(t, { 'i.png': Buffer.from([137, 80, 0, 1, 10, 13]) });
  const changed = Buffer.from([137, 80, 0, 2, 13, 10, 0]);
  r.write('i.png', changed);
  const file = await r.file('i.png');
  assert.equal(file.binary, true);
  assert.equal(file.hunks.length, 0);
  const { id } = await r.undo('i.png');
  assert.deepEqual(r.read('i.png'), Buffer.from([137, 80, 0, 1, 10, 13]));
  await r.restore(id);
  assert.deepEqual(r.read('i.png'), changed);
});

test('renames: a change inside is undone under the new name, the whole file under the old one', async (t) => {
  const old = lines(30);
  for (const staged of [false, true]) {
    const r = await makeRepo(t, { 'old name.txt': text(old) });
    const now = text(edit(old, { 4: 'four\n', 25: 'x\n' }));
    r.remove('old name.txt');
    r.write('sub/new.txt', now);
    if (staged) r.git('add', '-A');
    const file = await r.file('sub/new.txt');
    assert.deepEqual([file.status, file.oldPath], ['R', 'old name.txt']);
    await r.undo('sub/new.txt', 0);
    assert.equal(r.read('sub/new.txt').toString(), text(edit(old, { 25: 'x\n' })));
    const { id } = await r.undo('sub/new.txt');
    assert.equal(r.read('old name.txt').toString(), text(old));
    assert.equal(r.read('sub/new.txt'), null);
    await r.restore(id);
    assert.equal(r.read('old name.txt'), null);
    assert.equal(r.read('sub/new.txt').toString(), text(edit(old, { 25: 'x\n' })));
  }
});

test('a rename is not undone over a file that took the old name', async (t) => {
  const r = await makeRepo(t, { 'a.txt': text(lines(30)) });
  r.git('mv', 'a.txt', 'b.txt');
  const seen = await r.file('b.txt');
  r.write('.gitignore', 'a.txt\n');
  r.write('a.txt', 'precious, and ignored by git\n');
  assert.equal((await r.file('b.txt')).status, 'R');
  await assert.rejects(r.undo('b.txt'), /exists again/);
  assert.equal(seen.oldPath, 'a.txt');
  assert.equal(r.read('a.txt').toString(), 'precious, and ignored by git\n');
  assert.equal(r.read('b.txt').toString(), text(lines(30)));
});

test('a rename that changes only letter case can be undone and restored', async (t) => {
  const r = await makeRepo(t, { 'Readme.md': text(lines(10)) });
  r.git('mv', 'Readme.md', 'README.md');
  assert.equal((await r.file('README.md'))?.status, 'R');
  const { id } = await r.undo('README.md');
  assert.ok(readdirSync(r.root).includes('Readme.md'));
  assert.equal(r.read('Readme.md').toString(), text(lines(10)));
  await r.restore(id);
  assert.ok(readdirSync(r.root).includes('README.md'));
  assert.ok(!readdirSync(r.root).includes('Readme.md'));
  assert.equal(r.read('README.md').toString(), text(lines(10)));
});

test('file mode survives, and a mode change is undone with the file', { skip: windows }, async (t) => {
  const r = await makeRepo(t, { 'run.sh': text(lines(9)) });
  r.chmod('run.sh', 0o755);
  r.write('run.sh', text(edit(lines(9), { 2: 'x\n' })));
  assert.deepEqual((await r.file('run.sh')).modeChange, ['100644', '100755']);
  await r.undo('run.sh', 0);
  assert.deepEqual((await r.file('run.sh')).modeChange, ['100644', '100755']);
  const { id } = await r.undo('run.sh');
  assert.equal(await r.file('run.sh'), undefined);
  await r.restore(id);
  assert.deepEqual((await r.file('run.sh')).modeChange, ['100644', '100755']);
});

test('never writes through links or outside the repository', async (t) => {
  const outside = await makeRepo(t, { 'x.txt': 'outside\n' });
  const r = await makeRepo(t, { 'd/x.txt': 'inside\n' });
  r.remove('d');
  // A junction needs no special rights on Windows.
  symlinkSync(outside.root, r.at('d'), 'junction');
  const file = (await r.snap()).files.find((f) => f.path === 'd/x.txt');
  if (file) await assert.rejects(undo(r.repo, r.store, { path: file.path, rev: file.rev, keys: null }), Refused);
  assert.equal(outside.read('x.txt').toString(), 'outside\n');
  for (const name of ['../x', 'a/../../x', '.git/config', 'a/.GIT/x', '/etc/passwd', 'C:/x', 'a//b', '']) {
    await assert.rejects(undo(r.repo, r.store, { path: name, rev: 'x', keys: null }), Refused);
  }
});

test('conflicted files are shown but not undone', async (t) => {
  const r = await makeRepo(t, { f: 'a\n' });
  r.git('checkout', '-q', '-b', 'other');
  r.write('f', 'b\n'); r.commit();
  r.git('checkout', '-q', 'main');
  r.write('f', 'c\n'); r.commit();
  assert.throws(() => r.git('merge', 'other'));
  const file = await r.file('f');
  assert.match(file.reason, /merge conflict/);
  const before = r.read('f');
  await assert.rejects(r.undo('f', 0), Refused);
  assert.deepEqual(r.read('f'), before);
});

test('a repository without commits', async (t) => {
  const r = await makeRepo(t);
  r.write('a.txt', 'a\n');
  const snap = await r.snap();
  assert.deepEqual([snap.base, snap.files.length, snap.files[0].status], [null, 1, 'A']);
  const { id } = await r.undo('a.txt', 0);
  assert.ok(!existsSync(r.at('a.txt')));
  await r.restore(id);
  assert.equal(r.read('a.txt').toString(), 'a\n');
});
