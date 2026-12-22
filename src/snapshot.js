import { copyFile, lstat, mkdir, readFile, rm, stat, utimes } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { emptyTree, git, readBlob, resolveBase } from './git.js';
import { compareManifests } from './manifest.js';
import { parseDiff } from './patch.js';
import { decoderFor } from './encoding.js';
import { addRisks } from './risk.js';

export const MAX_UNTRACKED = 1000;        // more than this is a forgotten .gitignore, not a change to review
export const MAX_NEW_FILE = 2 * 1024 * 1024;
export const MAX_FILE = 100 * 1024 * 1024; // larger files are listed, but not hashed, backed up or undone
export const LARGE_DIFF = 3000;           // lines; the page loads bigger ones on request
const MAX_LINE = 2000;                    // characters shown of one line

export const hash = (...parts) => {
  const h = createHash('sha256');
  for (const part of parts) h.update(Buffer.isBuffer(part) ? part : String(part)).update('\0');
  return h.digest('hex').slice(0, 32);
};

const utf8 = new TextDecoder('utf-8', { fatal: true });
const decodeName = (bytes) => { try { return utf8.decode(bytes); } catch { return null; } };

/** Everything that differs between the base commit and the files on disk, untracked files included. */
export async function takeSnapshot(repo, { ref, cache = new Map() } = {}) {
  const fork = ref ? await resolveBase(repo, ref) : null;
  const status = await readStatus(repo);
  const base = fork ?? status.head;
  const notes = [];
  const extra = [];

  const wanted = [];
  for (const name of status.untracked.slice(0, MAX_UNTRACKED)) {
    if (name.endsWith('/')) {
      extra.push({ path: name, status: 'A', reason: 'A separate git repository inside this one. Run diffdesk there to review it.' });
      continue;
    }
    const info = await lstat(path.join(repo.root, name)).catch(() => null);
    if (info && info.size > MAX_NEW_FILE) {
      extra.push({ path: name, status: 'A', size: info.size, untracked: true, bigNew: true });
    } else if (info) wanted.push(name);
  }
  if (status.untracked.length > MAX_UNTRACKED) {
    notes.push(`${status.untracked.length - MAX_UNTRACKED} more untracked files are not shown. Is a folder missing from .gitignore?`);
  }

  const output = await diffWithUntracked(repo, base ?? await emptyTree(repo), wanted, status.unmerged);
  const untracked = new Set(status.untracked);
  const files = [];
  for (const entry of parseDiff(output)) files.push(await describe(repo, entry, { status, untracked, cache }));
  for (const item of extra) files.push(await describeExtra(repo, item, cache));

  const shown = new Set(files.flatMap((f) => [f.path, f.oldPath]));
  const stagedOnly = [...status.stagedDiffers].filter((name) => !shown.has(name));
  const version = hash(base ?? '', output, status.raw, ...files.map((f) => f.rev));
  return { base, branch: status.branch, files, notes, stagedOnly, version };
}

async function readStatus(repo) {
  const raw = await git(repo.root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--no-renames']);
  const stagedDeletions = new Set();
  const result = { raw, branch: null, head: null, untracked: [], unmerged: [], stagedDiffers: new Set() };
  for (const record of raw.toString('utf8').split('\0')) {
    if (record.startsWith('# branch.head ')) result.branch = record.slice(14);
    else if (/^# branch\.oid [0-9a-f]+$/.test(record)) result.head = record.slice(13);
    else if (record.startsWith('? ')) result.untracked.push(record.slice(2));
    else if (record.startsWith('u ')) result.unmerged.push(record.split(' ').slice(10).join(' '));
    else if (record.startsWith('1 ')) {
      const name = record.split(' ').slice(8).join(' ');
      if (record[2] !== '.' && record[3] !== '.') result.stagedDiffers.add(name);
      if (record[2] === 'D') stagedDeletions.add(name);
    }
  }
  // Deleted in the index, but on disk: git reports it as two separate things.
  for (const name of result.untracked) if (stagedDeletions.has(name)) result.stagedDiffers.add(name);
  return result;
}

let counter = 0;

/**
 * `git diff` ignores untracked files and finds no renames into them. A throwaway copy of the index
 * in which they are marked "intent to add" solves both, and leaves the user's index alone.
 */
async function diffWithUntracked(repo, base, untracked, unmerged) {
  await mkdir(repo.dataDir, { recursive: true });
  const index = path.join(repo.dataDir, `index-${process.pid}-${counter += 1}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    const original = await stat(repo.indexFile).catch(() => null);
    if (original) {
      await copyFile(repo.indexFile, index);
      // git re-reads files that are as new as the index. The copy must not look newer than the original.
      const time = Math.floor(original.mtimeMs / 1000);
      await utimes(index, time, time);
    }
    if (unmerged.length) await git(repo.root, ['update-index', '--force-remove', '-z', '--stdin'], { env, input: `${unmerged.join('\0')}\0` });
    const present = [];
    for (const name of unmerged) if (await lstat(path.join(repo.root, name)).catch(() => null)) present.push(name);
    const names = [...untracked, ...present];
    if (names.length) {
      await git(repo.root, ['add', '--intent-to-add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: names.join('\0') });
    }
    return await git(repo.root, [
      'diff', '--raw', '-z', '--patch', '--no-abbrev', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv',
      '--find-renames', '-U3', '--inter-hunk-context=0', '--diff-algorithm=histogram', '--ignore-submodules=none',
      '--submodule=short', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', base, '--',
    ], { env });
  } finally {
    await rm(index, { force: true });
    await rm(`${index}.lock`, { force: true });
  }
}

/** Hash of a file on disk; unchanged size and times reuse the earlier hash between refreshes. */
async function diskState(repo, name, cache) {
  const full = path.join(repo.root, name);
  const info = await lstat(full, { bigint: true }).catch(() => null);
  if (!info) return { sha: 'absent', size: 0 };
  const size = Number(info.size);
  if (!info.isFile()) return { sha: 'not-a-file', size, special: true };
  const stamp = `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}:${info.mode}`;
  if (size > MAX_FILE) return { sha: stamp, size, tooBig: true };
  const known = cache.get(name);
  if (known?.stamp === stamp) return known.state;
  const bytes = await readFile(full).catch(() => null);
  const state = bytes ? { sha: hash(bytes), size, mode: Number(info.mode) } : { sha: 'unreadable', size, special: true };
  cache.set(name, { stamp, state });
  return state;
}

async function describe(repo, entry, { status, untracked, cache }) {
  const name = decodeName(entry.pathBytes);
  const oldName = decodeName(entry.oldPathBytes);
  const isLink = [entry.oldMode, entry.newMode].includes('120000');
  const isRepo = [entry.oldMode, entry.newMode].includes('160000');
  const disk = name === null ? { sha: 'unknown', size: 0 } : await diskState(repo, name, cache);
  const renamed = entry.status === 'R' || entry.status === 'C';

  let reason = null;
  if (name === null || oldName === null) reason = 'The file name is not valid UTF-8. diffdesk shows the change but cannot undo it.';
  else if (isRepo) reason = 'A submodule. Review it inside its own folder.';
  else if (entry.status === 'T') reason = 'The file changed its type (file, link or submodule). Undo this one with git.';
  else if (isLink) reason = 'A symbolic link. Undo this one with git.';
  else if (status.unmerged.includes(name)) reason = 'This file has a merge conflict. Finish the merge first.';
  else if (disk.special) reason = 'This is not an ordinary readable file.';
  else if (disk.tooBig) reason = 'Larger than 100 MB. Undo this one with git.';

  const shownPath = name ?? entry.pathBytes.toString('latin1');
  const file = {
    path: shownPath,
    oldPath: renamed ? oldName ?? entry.oldPathBytes.toString('latin1') : null,
    status: entry.status,
    untracked: untracked.has(name),
    binary: entry.binary,
    modeChange: entry.status === 'M' || renamed ? (entry.oldMode !== entry.newMode ? [entry.oldMode, entry.newMode] : null) : null,
    size: disk.size,
    stagedDiffers: status.stagedDiffers.has(name),
    reason,
    rev: hash(entry.status, entry.oldOid, entry.oldMode, entry.newMode, oldName ?? '', disk.sha),
    diskSha: disk.sha,
    oldOid: entry.oldOid,
    oldMode: entry.oldMode,
    hunks: entry.hunks,
    manifest: name !== null && /(^|\/)package\.json$/.test(name) && !reason ? await manifestFindings(repo, entry, name, disk, cache) : null,
  };
  finish(file);
  return file;
}

/** Null when the two versions cannot be compared as JSON; then the rules for single lines apply. */
async function manifestFindings(repo, entry, name, disk, cache) {
  if (!['M', 'A', 'R'].includes(entry.status) || entry.binary || disk.size > MAX_NEW_FILE) return null;
  const key = `manifest:${name}`;
  const stamp = `${entry.status === 'A' ? '' : entry.oldOid}:${disk.sha}`;
  if (cache.get(key)?.stamp === stamp) return cache.get(key).findings;
  const now = await readFile(path.join(repo.root, name)).catch(() => null);
  const findings = now && compareManifests(entry.status === 'A' ? null : await readBlob(repo, entry.oldOid), now);
  cache.set(key, { stamp, findings });
  return findings;
}

async function describeExtra(repo, item, cache) {
  const disk = item.reason ? { sha: '', size: 0 } : await diskState(repo, item.path, cache);
  const reason = item.reason ?? (disk.special ? 'This is not an ordinary readable file.' : disk.tooBig ? 'Larger than 100 MB. Delete it yourself if you do not want it.' : null);
  const file = {
    path: item.path, oldPath: null, status: 'A', untracked: true, binary: false, bigNew: item.bigNew, modeChange: null,
    size: disk.size, stagedDiffers: false, reason, rev: hash('A', item.path, disk.sha), diskSha: disk.sha, oldOid: null, oldMode: null, hunks: [],
  };
  finish(file);
  return file;
}

/** Adds keys, decoded text and warnings. A key names a change by its place in the base commit, which undoing elsewhere never moves. */
function finish(file) {
  const total = file.hunks.reduce((sum, h) => sum + h.lines.length, 0);
  file.large = total > LARGE_DIFF;
  file.lineCount = total;
  file.added = 0;
  file.removed = 0;
  const { decode, encoding } = decoderFor(file.hunks);
  file.encoding = encoding;
  for (const hunk of file.hunks) {
    hunk.sectionText = decode(hunk.section);
    for (const line of hunk.lines) {
      if (line.type === '+') file.added += 1;
      if (line.type === '-') file.removed += 1;
      const text = decode(line.bytes);
      line.eol = /\r?\n$/.exec(text)?.[0] ?? '';
      line.text = text.slice(0, text.length - line.eol.length);
    }
    for (const run of hunk.runs) {
      const lines = hunk.lines.slice(run.from, run.to + 1);
      run.key = hash(file.path, run.oldStart, ...lines.map((l) => Buffer.concat([Buffer.from(l.type), l.bytes])));
      run.quiet = quietChange(lines);
    }
  }
  // Without text to show, the key covers the content; otherwise only what the file header says (rename, mode).
  file.key = file.hunks.length && !file.large ? hash('meta', file.path, file.oldPath ?? '', file.modeChange ?? '') : hash('file', file.path, file.rev);
  addRisks(file);
}

/** "eol" or "space" when a run changes only line endings or only white space. */
function quietChange(lines) {
  const side = (type, map) => lines.filter((l) => l.type === type).map(map).join('\n');
  if (!lines.some((l) => l.type === '-') || !lines.some((l) => l.type === '+')) {
    return lines.every((l) => l.text.trim() === '') ? 'space' : null;
  }
  if (side('-', (l) => l.text) === side('+', (l) => l.text)) return 'eol';
  const squeeze = (type) => side(type, (l) => l.text).replace(/\s+/g, '');
  return squeeze('-') === squeeze('+') ? 'space' : null;
}

/** The part of a file that goes to the page. */
export function toJSON(file, { full = false } = {}) {
  const hide = file.large && !full;
  const hidden = hide ? file.hunks.flatMap((h) => h.risks) : [];
  return {
    path: file.path, oldPath: file.oldPath, status: file.status, untracked: file.untracked, binary: file.binary,
    modeChange: file.modeChange, size: file.size, stagedDiffers: file.stagedDiffers, reason: file.reason, rev: file.rev,
    key: file.key, large: file.large, bigNew: Boolean(file.bigNew), lineCount: file.lineCount, added: file.added, removed: file.removed,
    encoding: file.encoding,
    allKeys: hide ? file.hunks.flatMap((h) => h.runs.map((r) => r.key)) : undefined,
    risks: [...file.risks, ...hidden.filter((r, i) => hidden.findIndex((o) => o.text === r.text) === i)],
    hunks: hide ? [] : file.hunks.map((h) => ({
      oldStart: h.oldStart, newStart: h.newStart, oldCount: h.oldCount, newCount: h.newCount, section: h.sectionText, risks: h.risks,
      runs: h.runs.map(({ from, to, key, quiet }) => ({ from, to, key, quiet })),
      lines: h.lines.map((l) => [l.type, l.text.slice(0, MAX_LINE), (l.eol === '' ? 1 : 0) | (l.eol === '\r\n' ? 2 : 0) | (l.text.length > MAX_LINE ? 4 : 0)]),
    })),
  };
}
