import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Refused, undo } from '../src/actions.js';
import { edit, lines, makeRepo, text } from './helpers.js';

test('undoes exactly the chosen change and nothing else, in any order', async (t) => {
  const old = lines(60);
  const changes = [{ 5: 'five\n' }, { 7: 'seven\n' }, { 30: '' }, { 50: 'line 50\nadded a\nadded b\n' }];
  const orders = { a: [0, 0, 0, 0], b: [3, 2, 1, 0], c: [1, 2, 0, 0] };
  const r = await makeRepo(t, Object.fromEntries(Object.keys(orders).map((name) => [name, text(old)])));
  for (const [name, order] of Object.entries(orders)) {
    const left = [...changes];
    r.write(name, text(edit(old, Object.assign({}, ...left))));
    for (const n of order) {
      await r.undo(name, n);
      left.splice(n, 1);
      assert.equal(r.read(name).toString(), text(edit(old, Object.assign({}, ...left))));
    }
  }
  assert.equal(r.git('status', '--porcelain').toString(), '');
});

test('refuses when the file changed on disk after the page loaded, and changes nothing', async (t) => {
  const old = lines(20);
  const r = await makeRepo(t, { f: text(old) });
  r.write('f', text(edit(old, { 3: 'x\n' })));
  const seen = await r.file('f');
  const newer = text(edit(old, { 3: 'x\n', 15: 'someone else\n' }));
  r.write('f', newer);
  const request = { path: 'f', rev: seen.rev, keys: [seen.hunks[0].runs[0].key] };
  await assert.rejects(undo(r.repo, r.store, request), (e) => e instanceof Refused && e.details.stale);
  assert.equal(r.read('f').toString(), newer);
  assert.deepEqual(await r.store.backups(), []);

  r.remove('f'); // deleted in the meantime
  await assert.rejects(undo(r.repo, r.store, request), Refused);
  assert.equal(r.read('f'), null);
  r.write('f', text(old)); // reverted by hand in the meantime
  await assert.rejects(undo(r.repo, r.store, request), Refused);
});

test('refuses line-ending changes that git itself does not show', async (t) => {
  const r = await makeRepo(t, { f: text(lines(9)) }, { 'core.autocrlf': 'true' });
  r.write('f', text(edit(lines(9), { 3: 'x\n' })));
  const seen = await r.file('f');
  r.write('f', text(edit(lines(9, '\r\n'), { 3: 'x\r\n' })));
  await assert.rejects(undo(r.repo, r.store, { path: 'f', rev: seen.rev, keys: [seen.hunks[0].runs[0].key] }), Refused);
});

test('refuses when a new commit moved the base', async (t) => {
  const r = await makeRepo(t, { f: 'a\n' });
  r.write('f', 'b\n');
  const seen = await r.file('f');
  r.commit();
  r.write('f', 'b\nc\n');
  await assert.rejects(undo(r.repo, r.store, { path: 'f', rev: seen.rev, keys: null }), Refused);
  assert.equal(r.read('f').toString(), 'b\nc\n');
});

test('staged and unstaged changes: the index is never touched, and the page is told about it', async (t) => {
  const old = lines(30);
  const r = await makeRepo(t, { f: text(old) });
  r.write('f', text(edit(old, { 3: 'staged\n' })));
  r.git('add', 'f');
  r.write('f', text(edit(old, { 3: 'staged\n', 25: 'unstaged\n' })));
  const index = () => r.git('ls-files', '-s').toString();
  const before = index();
  assert.equal((await r.file('f')).stagedDiffers, true);
  await r.undo('f', 0);
  assert.equal(r.read('f').toString(), text(edit(old, { 25: 'unstaged\n' })));
  await r.undo('f', 0);
  assert.equal(r.read('f').toString(), text(old));
  assert.equal(index(), before);
  const snap = await r.snap();
  assert.deepEqual([snap.files.length, snap.stagedOnly], [0, ['f']]);
});

test('restore out of order: a later undo of the same file goes back with the earlier one', async (t) => {
  const old = lines(40);
  const r = await makeRepo(t, { f: text(old), g: 'g\n' });
  const now = text(edit(old, { 3: 'x\n', 20: 'y\n', 38: 'z\n' }));
  r.write('f', now);
  r.write('g', 'changed\n');
  const first = await r.undo('f', 0);
  const other = await r.undo('g');
  const second = await r.undo('f', 0);
  const middle = text(edit(old, { 20: 'y\n', 38: 'z\n' }));
  await r.restore(second.id);
  assert.equal(r.read('f').toString(), middle);
  const third = await r.undo('f', 1);
  assert.equal((await r.restore(first.id)).restored, 2);
  assert.equal(r.read('f').toString(), now);
  assert.equal(r.read('g').toString(), 'g\n');
  await assert.rejects(r.restore(third.id), /already restored/);
  await r.restore(other.id);
  assert.equal(r.read('g').toString(), 'changed\n');
});

test('restore refuses to overwrite newer work; forced, it saves that work first', async (t) => {
  const r = await makeRepo(t, { f: 'a\n' });
  r.write('f', 'b\n');
  const { id } = await r.undo('f');
  r.write('f', 'newer work\n');
  await assert.rejects(r.restore(id), (e) => e instanceof Refused && e.details.canForce);
  assert.equal(r.read('f').toString(), 'newer work\n');
  const { saved } = await r.restore(id, { force: true });
  assert.equal(r.read('f').toString(), 'b\n');
  await r.restore(saved);
  assert.equal(r.read('f').toString(), 'newer work\n');
});

test('a damaged backup is not written over the file', async (t) => {
  const r = await makeRepo(t, { f: 'a\n' });
  r.write('f', 'b\n');
  const { id } = await r.undo('f');
  writeFileSync(path.join(r.store.backupDir, id, '0.bak'), 'junk');
  await assert.rejects(r.restore(id), /damaged/);
  assert.equal(r.read('f').toString(), 'a\n');
});

test('a read-only file is left alone with a clear message', { skip: process.getuid?.() === 0 }, async (t) => {
  const r = await makeRepo(t, { f: 'a\n' });
  r.write('f', 'b\n');
  r.chmod('f', 0o444);
  await assert.rejects(r.undo('f', 0), /locked or read-only\. Nothing was changed/);
  assert.equal(r.read('f').toString(), 'b\n');
  assert.deepEqual(await r.store.backups(), []);
  r.chmod('f', 0o644);
});

/** Runs `meddle` at the worst moment: after the backup was made and before the file is written. */
const lateChange = (store, meddle) => Object.assign(Object.create(store), {
  addBackup: async (about) => { const entry = await store.addBackup(about); meddle(); return entry; },
});

test('a file saved in the last moment before the write is not overwritten', async (t) => {
  const r = await makeRepo(t, { f: 'a\n' });
  r.write('f', 'b\n');
  const { rev } = await r.file('f');
  const store = lateChange(r.store, () => r.write('f', 'saved in an editor\n'));
  await assert.rejects(undo(r.repo, store, { path: 'f', rev, keys: null }), Refused);
  assert.equal(r.read('f').toString(), 'saved in an editor\n');
  assert.deepEqual(await r.store.backups(), []);
});

test('when the second step of a rename undo fails, the first one is taken back', async (t) => {
  const r = await makeRepo(t, { old: text(lines(20)) });
  r.git('mv', 'old', 'new');
  const { rev } = await r.file('new');
  const store = lateChange(r.store, () => r.write('new', 'saved in an editor\n'));
  await assert.rejects(undo(r.repo, store, { path: 'new', rev, keys: null }), Refused);
  assert.equal(r.read('old'), null);
  assert.equal(r.read('new').toString(), 'saved in an editor\n');
});
