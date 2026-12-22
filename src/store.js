import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { hash } from './snapshot.js';

const KEEP_DAYS = 30;
const EMPTY = { kept: [], comments: [], cleared: [], told: [], prefs: {} };

/** Writes and flushes, so that a backup is really on disk before the original is touched. */
async function writeSafe(file, data) {
  const handle = await open(file, 'w', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function replaceFile(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  await writeSafe(temp, data);
  for (let tries = 0; ; tries += 1) {
    try { return await rename(temp, file); } catch (error) {
      // On Windows a virus scanner or another reader can hold the file for a moment.
      if (tries >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) { await rm(temp, { force: true }); throw error; }
      await new Promise((r) => setTimeout(r, 30 * (tries + 1)));
    }
  }
}

/** Review state and backups, all inside .git/diffdesk: never committed, never in the working tree. */
export class Store {
  constructor(dataDir) {
    this.stateFile = path.join(dataDir, 'state.json');
    this.backupDir = path.join(dataDir, 'backups');
  }

  async read() {
    try {
      return { ...structuredClone(EMPTY), ...JSON.parse(await readFile(this.stateFile, 'utf8')) };
    } catch (error) {
      if (error.code === 'ENOENT') return structuredClone(EMPTY);
      if (!(error instanceof SyntaxError)) throw error;
      await rename(this.stateFile, `${this.stateFile}.damaged`).catch(() => {});
      return structuredClone(EMPTY);
    }
  }

  async update(change) {
    const state = await this.read();
    const result = await change(state);
    await mkdir(path.dirname(this.stateFile), { recursive: true });
    await replaceFile(this.stateFile, JSON.stringify(state, null, 1));
    return result;
  }

  /** Saves what is about to be overwritten. `files`: [{ path, before, beforeMode, after, afterMode }], null means "no file". */
  async addBackup({ kind, path: name, keys = [], quote = null, files }) {
    // Restoring depends on the order, so a new id is always later than every existing one.
    const last = (await this.backups()).at(-1);
    const time = Math.max(Date.now(), last ? Date.parse(last.time) + 1 : 0);
    const id = `${new Date(time).toISOString().replace(/[-:.]/g, '')}-${randomBytes(3).toString('hex')}`;
    const dir = path.join(this.backupDir, id);
    await mkdir(dir, { recursive: true });
    const entry = { id, time: new Date(time).toISOString(), kind, path: name, keys, quote, restored: false, files: [] };
    for (const [i, file] of files.entries()) {
      const stored = file.before === null ? null : `${i}.bak`;
      if (stored) await writeSafe(path.join(dir, stored), file.before);
      entry.files.push({
        path: file.path, stored, beforeMode: file.beforeMode ?? null, afterMode: file.afterMode ?? null,
        beforeSha: file.before === null ? 'absent' : hash(file.before), afterSha: file.after === null ? 'absent' : hash(file.after),
      });
    }
    await writeSafe(path.join(dir, 'entry.json'), JSON.stringify(entry, null, 1));
    return entry;
  }

  /** Oldest first. A folder without a complete entry.json was never used for a change. */
  async backups() {
    const names = await readdir(this.backupDir).catch(() => []);
    const entries = await Promise.all(names.sort().map(async (name) => {
      try { return JSON.parse(await readFile(path.join(this.backupDir, name, 'entry.json'), 'utf8')); } catch { return null; }
    }));
    return entries.filter(Boolean);
  }

  async readBackup(entry, file) {
    if (file.stored === null) return null;
    const bytes = await readFile(path.join(this.backupDir, entry.id, file.stored));
    if (hash(bytes) !== file.beforeSha) throw new Error(`The backup of ${file.path} is damaged.`);
    return bytes;
  }

  async markRestored(entries) {
    for (const entry of entries) {
      await replaceFile(path.join(this.backupDir, entry.id, 'entry.json'), JSON.stringify({ ...entry, restored: true }, null, 1));
    }
  }

  dropBackup(entry) {
    return rm(path.join(this.backupDir, entry.id), { recursive: true, force: true });
  }

  async pruneOld(now = Date.now()) {
    for (const entry of await this.backups()) {
      if (now - Date.parse(entry.time) > KEEP_DAYS * 86400e3) await this.dropBackup(entry);
    }
  }
}
