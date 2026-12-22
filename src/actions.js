import { chmod, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readBlob, readCheckout } from './git.js';
import { PatchMismatch, revertRuns } from './patch.js';
import { hash, takeSnapshot } from './snapshot.js';

/** The request was understood and turned down; nothing was changed. */
export class Refused extends Error {
  constructor(message, details = {}) { super(message); this.details = details; }
}

const STALE = 'This file changed on disk after the page showed it. Nothing was undone. Look at the new version and try again.';

/** Turns a path from git into a path on disk, and refuses anything that could lead out of the working tree. */
export async function safePath(root, name) {
  const parts = name.split('/');
  const odd = parts.some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git' || (path.sep === '\\' && /[\\:]/.test(p)));
  if (odd || name.includes('\0') || path.isAbsolute(name)) throw new Refused(`Unsafe path: ${name}`);
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => null);
    if (!info) break;
    if (!info.isDirectory()) throw new Refused(`${path.relative(root, current)} is a link or a file, so ${name} may lie outside the repository.`);
  }
  return path.join(root, ...parts);
}

/** With `exact`, a file that Windows or macOS finds under another spelling (Readme.md, README.md) does not count. */
async function readDisk(root, name, { exact = false } = {}) {
  const full = await safePath(root, name);
  const info = await lstat(full).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  const absent = { bytes: null, mode: null };
  if (!info) return absent;
  if (exact && !(await readdir(path.dirname(full))).some((n) => n.normalize() === path.basename(full).normalize())) return absent;
  if (!info.isFile()) throw new Refused(`${name} is not an ordinary file.`);
  return { bytes: await readFile(full), mode: info.mode & 0o777 };
}

/** True when two names in a plan differ only in letter case, and so may be one file. */
const sameSpelling = (names) => new Set(names.map((n) => n.normalize().toLowerCase())).size < names.length;

const same = (a, b) => (a === null || b === null ? a === b : a.equals(b));

async function put(root, { path: name, mode }, bytes) {
  const full = await safePath(root, name);
  if (bytes === null) return rm(full, { force: true });
  await mkdir(path.dirname(full), { recursive: true });
  // Written in place on purpose: this keeps permissions, hard links and open editors intact. The backup covers a crash.
  await writeFile(full, bytes, mode === null || mode === undefined ? {} : { mode });
  if (process.platform !== 'win32' && mode) await chmod(full, mode);
}

/** Applies a plan to disk, reads it back, and puts everything back if a step fails. */
async function apply(repo, store, plan, about) {
  const entry = await store.addBackup({ ...about, files: plan });
  const exact = { exact: sameSpelling(plan.map((s) => s.path)) };
  const done = [];
  try {
    for (const step of plan) {
      // The last look before writing: someone may have saved the file while the backup was made.
      if (!same((await readDisk(repo.root, step.path, exact)).bytes, step.before)) throw new Refused(STALE);
      done.push(step);
      await put(repo.root, { path: step.path, mode: step.afterMode }, step.after);
      if (!same((await readDisk(repo.root, step.path, exact)).bytes, step.after)) throw new Error(`${step.path} could not be written completely.`);
    }
    return entry;
  } catch (error) {
    const stuck = [];
    for (const step of done.reverse()) {
      try {
        await put(repo.root, { path: step.path, mode: step.beforeMode }, step.before);
      } catch { /* checked below: a locked file was often not changed at all */ }
      const now = await readDisk(repo.root, step.path, exact).catch(() => ({ bytes: undefined }));
      if (now.bytes === undefined || !same(now.bytes, step.before)) stuck.push(step.path);
    }
    if (stuck.length) throw new Error(`${error.message} ${stuck.join(', ')} could not be put back either; the original is in ${path.join(store.backupDir, entry.id)}`);
    await store.dropBackup(entry);
    if (error instanceof Refused) throw error;
    const locked = ['EBUSY', 'EPERM', 'EACCES'].includes(error.code);
    throw new Refused(locked ? `${error.path ? path.relative(repo.root, error.path) : 'The file'} is locked or read-only. Nothing was changed.` : `Nothing was changed: ${error.message}`);
  }
}

/**
 * Undoes chosen runs (`keys`), or a whole file (`keys` is null), as the page showed them.
 * `rev` is the version of the file the user looked at; any other version on disk is refused.
 */
export async function undo(repo, store, { path: name, rev, keys = null }, { ref } = {}) {
  const file = (await takeSnapshot(repo, { ref })).files.find((f) => f.path === name);
  if (!file || file.rev !== rev) throw new Refused(STALE, { stale: true });
  if (file.reason) throw new Refused(file.reason);
  const plan = keys === null ? await planFile(repo, file) : await planRuns(repo, file, keys);
  const runs = file.hunks.flatMap((h) => h.runs.map((run) => ({ h, run }))).filter(({ run }) => keys === null || keys.includes(run.key));
  return apply(repo, store, plan, { kind: keys === null ? 'file' : 'change', path: name, keys: [...runs.map(({ run }) => run.key), ...(keys === null ? [file.key] : [])], quote: quoteOf(file, runs) });
}

function quoteOf(file, runs) {
  const lines = runs.flatMap(({ h, run }) => h.lines.slice(run.from, run.to + 1).map((l) => [l.type, l.text.slice(0, 300)]));
  return {
    status: file.status, oldPath: file.oldPath, line: runs[0]?.run.newStart ?? null, section: runs[0]?.h.sectionText ?? '',
    total: lines.length, lines: lines.slice(0, 12),
  };
}

async function planRuns(repo, file, keys) {
  const all = file.hunks.flatMap((h) => h.runs);
  const chosen = new Set(all.filter((run) => keys.includes(run.key)));
  if (!chosen.size || chosen.size !== new Set(keys).size) throw new Refused('This change is no longer in the file.', { stale: true });
  if (file.status === 'A' || file.status === 'D') return planFile(repo, file); // the only run is the whole file
  const disk = await readDisk(repo.root, file.path);
  await checkRev(file, disk);
  const [blob, checkout] = await Promise.all([readBlob(repo, file.oldOid), readCheckout(repo, file.oldOid, file.path)]);
  let after;
  try {
    after = revertRuns({ disk: disk.bytes, blob, checkout, hunks: file.hunks, chosen });
  } catch (error) {
    if (!(error instanceof PatchMismatch)) throw error;
    throw new Refused('git converts this file when it reads it (a filter such as LFS, or an encoding), so single changes cannot be undone safely. You can undo the whole file.');
  }
  return [{ path: file.path, before: disk.bytes, after, beforeMode: disk.mode, afterMode: disk.mode }];
}

/** The snapshot hashed the file a moment ago; what we are about to change must be exactly that. */
async function checkRev(file, disk) {
  const sha = disk.bytes === null ? 'absent' : hash(disk.bytes);
  if (sha !== file.diskSha) throw new Refused(STALE, { stale: true });
}

async function planFile(repo, file) {
  const disk = await readDisk(repo.root, file.path);
  await checkRev(file, disk);
  const remove = { path: file.path, before: disk.bytes, beforeMode: disk.mode, after: null, afterMode: null };
  if (file.status === 'A' || file.status === 'C') return [remove];

  const target = file.oldPath ?? file.path;
  const after = await readCheckout(repo, file.oldOid, target);
  const afterMode = process.platform === 'win32' ? null : withExec(disk.mode ?? 0o644, file.oldMode === '100755');
  if (file.status !== 'R') return [{ path: target, before: disk.bytes, beforeMode: disk.mode, after, afterMode }];

  const old = await readDisk(repo.root, target, { exact: true });
  const restore = { path: target, before: null, beforeMode: null, after, afterMode };
  if (old.bytes !== null) throw new Refused(`${target} exists again, so the rename cannot be undone. Nothing was changed.`);
  return inOrder([restore, remove]);
}

/** Creates before it deletes, so a copy is on disk at every moment, except when both names may be one file. */
function inOrder(plan) {
  const deletes = plan.filter((s) => s.after === null);
  const writes = plan.filter((s) => s.after !== null);
  return sameSpelling(plan.map((s) => s.path)) ? [...deletes, ...writes] : [...writes, ...deletes];
}

const withExec = (mode, exec) => (exec ? mode | ((mode & 0o444) >> 2) : mode & ~0o111);

/**
 * Puts back the bytes saved before an undo. Later undos of the same file go back with it, because they were made on top.
 * If someone else changed the file since, it is refused, unless `force`; then the present version is backed up first.
 */
export async function restore(repo, store, id, { force = false } = {}) {
  const entries = await store.backups();
  const start = entries.findIndex((e) => e.id === id);
  const target = entries[start];
  if (!target) throw new Refused('This backup does not exist any more.');
  if (target.restored) throw new Refused('This was already restored.');

  const chain = [];
  const first = new Map(); // path -> what it was before the earliest undo in the chain
  const last = new Map();  // path -> what the latest undo left behind
  for (const entry of entries.slice(start)) {
    if (entry.restored || (entry !== target && !entry.files.some((f) => first.has(f.path)))) continue;
    chain.push(entry);
    for (const file of entry.files) {
      if (!first.has(file.path)) first.set(file.path, { entry, file });
      last.set(file.path, file);
    }
  }

  const plan = [];
  const changed = [];
  const exact = { exact: sameSpelling([...first.keys()]) };
  for (const [name, { entry, file }] of first) {
    const disk = await readDisk(repo.root, name, exact);
    if ((disk.bytes === null ? 'absent' : hash(disk.bytes)) !== last.get(name).afterSha) changed.push(name);
    plan.push({ path: name, before: disk.bytes, beforeMode: disk.mode, after: await store.readBackup(entry, file), afterMode: file.beforeMode });
  }
  if (changed.length && !force) {
    throw new Refused(`${changed.join(', ')} changed after the undo. Restoring would overwrite the newer version.`, { canForce: true, id });
  }

  const saved = await apply(repo, store, inOrder(plan), { kind: 'replaced', path: target.path });
  await store.markRestored(chain);
  if (changed.length) return { restored: chain.length, saved: saved.id };
  await store.dropBackup(saved); // the replaced bytes were made by the undo itself
  return { restored: chain.length, saved: null };
}
