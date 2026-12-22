import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRepo } from '../src/git.js';
import { Store } from '../src/store.js';
import { takeSnapshot } from '../src/snapshot.js';
import { restore, undo } from '../src/actions.js';

/** A temporary repository with its own identity, driven by the real git. */
export async function makeRepo(t, files = {}, config = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'diffdesk-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
  git('init', '-q', '-b', 'main', '--template=');
  const settings = { 'user.name': 'Test', 'user.email': 'test@example.com', 'core.autocrlf': 'false', 'commit.gpgsign': 'false', 'gc.auto': '0', ...config };
  // Written directly: starting git once per setting is slow on Windows.
  appendFileSync(path.join(root, '.git', 'config'), Object.entries(settings).map(([key, value]) => {
    const dot = key.lastIndexOf('.');
    const [section, sub] = [key.slice(0, dot).split('.')[0], key.slice(0, dot).split('.')[1]];
    return `[${section}${sub ? ` "${sub}"` : ''}]\n\t${key.slice(dot + 1)} = ${value}\n`;
  }).join(''));
  const at = (name) => path.join(root, name);
  const write = (name, data) => { mkdirSync(path.dirname(at(name)), { recursive: true }); writeFileSync(at(name), data); };
  const read = (name) => (existsSync(at(name)) ? readFileSync(at(name)) : null);
  const commit = (message = 'x') => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', message); };
  for (const [name, data] of Object.entries(files)) write(name, data);
  if (Object.keys(files).length) commit();
  const repo = await openRepo(root);
  const store = new Store(repo.dataDir);
  const snap = (options) => takeSnapshot(repo, options);
  const file = async (name) => (await snap()).files.find((f) => f.path === name);
  return {
    root, git, at, write, read, commit, repo, store, snap, file, chmod: (name, mode) => chmodSync(at(name), mode),
    remove: (name) => rmSync(at(name), { recursive: true }),
    /** Undoes the n-th run of a file, or the whole file without n. */
    async undo(name, n) {
      const f = await file(name);
      const keys = n === undefined ? null : [f.hunks.flatMap((h) => h.runs)[n].key];
      return undo(repo, store, { path: name, rev: f.rev, keys });
    },
    restore: (id, options) => restore(repo, store, id, options),
  };
}

export const lines = (n, eol = '\n') => Array.from({ length: n }, (_, i) => `line ${i + 1}${eol}`);

export const text = (list) => list.join('');

/** Replaces lines by their number; an empty string deletes the line. */
export const edit = (list, changes) => list.map((l, i) => (i + 1 in changes ? changes[i + 1] : l));

/** Small seeded generator, so that a failing case can be repeated. */
export function random(seed) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}
