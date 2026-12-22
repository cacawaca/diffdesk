import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildPrompt } from './prompt.js';
import { Refused, restore, undo } from './actions.js';
import { GitError } from './git.js';
import { hash, takeSnapshot, toJSON } from './snapshot.js';

const PAGE_FILES = {
  '': ['index.html', 'text/html; charset=utf-8'],
  'app.js': ['app.js', 'text/javascript; charset=utf-8'],
  'highlight.js': ['highlight.js', 'text/javascript; charset=utf-8'],
  'words.js': ['words.js', 'text/javascript; charset=utf-8'],
  'press.js': ['press.js', 'text/javascript; charset=utf-8'],
  'locate.js': ['locate.js', 'text/javascript; charset=utf-8'],
  'style.css': ['style.css', 'text/css; charset=utf-8'],
};
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};
const MAX_BODY = 4 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const bad = (message) => new HttpError(400, message);
const need = (condition, message) => { if (!condition) throw bad(message); };
const isText = (value, max) => typeof value === 'string' && value.length <= max;

/** The operations behind the page. Everything that writes runs one at a time. */
export function createDesk({ repo, store, ref, out }) {
  const cache = new Map();
  let queue = Promise.resolve();
  const exclusive = (job) => {
    const result = queue.then(job);
    queue = result.catch(() => {});
    return result;
  };
  const snapshot = () => takeSnapshot(repo, { ref, cache });
  const outFile = path.resolve(out ?? path.join(repo.dataDir, 'review.md'));

  const undoneSince = (backups, told) => backups.filter((e) => !e.restored && e.kind !== 'replaced' && !told.includes(e.id));

  async function state({ v } = {}) {
    const [snap, saved, backups] = await Promise.all([snapshot(), store.read(), store.backups()]);
    const version = hash(snap.version, JSON.stringify(saved), ...backups.map((e) => `${e.id}${e.restored}`));
    if (v === version) return { same: true };
    // A change with the key of an undone one was made again after the undo.
    const undone = new Set(backups.filter((e) => !e.restored).flatMap((e) => e.keys));
    const files = snap.files.map((f) => toJSON(f));
    for (const file of files) {
      const again = file.hunks.some((h) => h.runs.some((r) => undone.has(r.key))) || file.allKeys?.some((k) => undone.has(k)) || undone.has(file.key);
      if (again) file.risks.unshift({ rule: 'came-back', weight: 99, text: 'You undid this before, and it is back' });
    }
    return {
      repo: path.basename(repo.root), branch: snap.branch, ref: ref ?? null, version, files, notes: snap.notes, stagedOnly: snap.stagedOnly,
      kept: saved.kept, comments: saved.comments, prefs: saved.prefs, canPutBack: saved.cleared.length > 0,
      unsent: undoneSince(backups, saved.told).length,
      history: backups.slice(-200).reverse().map(({ id, time, kind, path: name, quote, restored }) => ({ id, time, kind, path: name, restored, line: quote?.line ?? null, total: quote?.total ?? 0 })),
    };
  }

  async function prompt() {
    const [snap, saved, backups] = await Promise.all([snapshot(), store.read(), store.backups()]);
    const files = snap.files.map((f) => toJSON(f, { full: true }));
    return buildPrompt({ comments: saved.comments, files, undone: undoneSince(backups, saved.told) });
  }

  return {
    state,
    prompt,
    outFile,
    async file({ path: name }) {
      const file = (await snapshot()).files.find((f) => f.path === name);
      if (!file) throw new HttpError(404, 'This file has no changes now.');
      return toJSON(file, { full: true });
    },
    undo(body) {
      need(isText(body.path, 8192) && isText(body.rev, 64), 'path and rev are required');
      need(body.keys === null || (Array.isArray(body.keys) && body.keys.length > 0 && body.keys.length <= 100000 && body.keys.every((k) => isText(k, 64))), 'keys must be null or a list');
      return exclusive(async () => ({ id: (await undo(repo, store, { path: body.path, rev: body.rev, keys: body.keys }, { ref })).id }));
    },
    restore(body) {
      need(isText(body.id, 100), 'id is required');
      return exclusive(() => restore(repo, store, body.id, { force: body.force === true }));
    },
    keep(body) {
      need(Array.isArray(body.keys) && body.keys.length <= 100000 && body.keys.every((k) => isText(k, 64)), 'keys must be a list');
      return exclusive(async () => {
        const live = new Set((await snapshot()).files.flatMap((f) => [f.key, ...f.hunks.flatMap((h) => h.runs.map((r) => r.key))]));
        return store.update((s) => {
          const kept = new Set(s.kept.filter((k) => live.has(k)));
          for (const key of body.keys) if (body.kept === false) kept.delete(key); else if (live.has(key)) kept.add(key);
          s.kept = [...kept];
          return {};
        });
      });
    },
    comment(body) {
      need(isText(body.path, 8192) && isText(body.body, 20000) && body.body.trim(), 'path and body are required');
      need(body.id === undefined || isText(body.id, 40), 'bad id');
      need(Array.isArray(body.quote) && body.quote.length <= 5000 && body.quote.every((l) => Array.isArray(l) && [' ', '+', '-'].includes(l[0]) && isText(l[1], 2000)), 'bad quote');
      const line = (n) => (Number.isSafeInteger(n) && n > 0 ? n : null);
      return exclusive(() => store.update((s) => {
        const known = s.comments.find((c) => c.id === body.id);
        if (known) { known.body = body.body.trim(); return { id: known.id }; }
        const id = randomBytes(8).toString('hex');
        s.comments.push({ id, path: body.path, side: body.side === 'old' ? 'old' : 'new', start: line(body.start), end: line(body.end), quote: body.quote.map(([t, x]) => [t, x]), body: body.body.trim() });
        return { id };
      }));
    },
    uncomment(body) {
      need(isText(body.id, 40), 'id is required');
      return exclusive(() => store.update((s) => { s.comments = s.comments.filter((c) => c.id !== body.id); return {}; }));
    },
    /** After handing the review over: comments go away (once undoable) and undone changes are not mentioned again. */
    clear() {
      return exclusive(async () => {
        const ids = (await store.backups()).map((e) => e.id);
        return store.update((s) => {
          s.cleared = [{ comments: s.comments, told: s.told }];
          s.comments = [];
          s.told = ids;
          return {};
        });
      });
    },
    putBack() {
      return exclusive(() => store.update((s) => {
        const last = s.cleared.pop();
        if (last) { s.comments = [...last.comments, ...s.comments]; s.told = last.told; }
        return {};
      }));
    },
    prefs(body) {
      return exclusive(() => store.update((s) => {
        if (['unified', 'split'].includes(body.view)) s.prefs.view = body.view;
        if (typeof body.wrap === 'boolean') s.prefs.wrap = body.wrap;
        return {};
      }));
    },
    async save() {
      const text = await prompt();
      need(text, 'There is nothing to save yet.');
      await writeFile(outFile, text);
      return { file: outFile };
    },
  };
}

function sameSecret(given, secret) {
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Too large');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('Not JSON'); }
  need(body && typeof body === 'object' && !Array.isArray(body), 'Expected a JSON object');
  return body;
}

/**
 * Serves the page on 127.0.0.1. Every request needs the secret path; writes also need the page's own Origin and JSON,
 * so neither another site in the browser nor DNS rebinding can reach it.
 */
export async function startServer({ desk, port = 0, wait = false, onFinish = () => {} }) {
  const secret = randomBytes(24).toString('base64url');
  let once = randomBytes(24).toString('base64url');
  let hosts;
  let origins;

  const reads = { 'api/state': (q) => desk.state(q), 'api/file': (q) => desk.file(q), 'api/prompt': async () => ({ text: await desk.prompt() }) };
  const writes = {
    'api/undo': desk.undo, 'api/restore': desk.restore, 'api/keep': desk.keep, 'api/comment': desk.comment, 'api/uncomment': desk.uncomment,
    'api/clear': desk.clear, 'api/put-back': desk.putBack, 'api/prefs': desk.prefs, 'api/save': desk.save,
    ...(wait && { 'api/finish': async () => { const text = await desk.prompt(); await desk.clear(); setTimeout(() => onFinish(text), 50); return {}; } }),
  };

  async function route(req, res) {
    if (!hosts.has(req.headers.host)) throw new HttpError(421, 'Wrong host');
    const url = new URL(req.url, 'http://localhost');
    const [, given = '', ...rest] = url.pathname.split('/');

    // The browser is started with a one-time address, because other users of the machine can see command lines.
    if (given === 'open' && once && sameSecret(rest[0] ?? '', once) && req.method === 'GET') {
      once = null;
      res.writeHead(302, { ...HEADERS, Location: `/${secret}/` });
      return res.end();
    }
    if (!sameSecret(given, secret)) throw new HttpError(404, 'Not found. Open the address that diffdesk printed in the terminal.');
    const site = req.headers['sec-fetch-site'];
    const isPage = rest.length === 1 && rest[0] === '';
    if (site && site !== 'same-origin' && !(isPage && site === 'none')) throw new HttpError(403, 'Cross-site request');

    const name = rest.join('/');
    if (req.method === 'GET') {
      if (Object.hasOwn(PAGE_FILES, name) && rest.length === 1) {
        const [file, type] = PAGE_FILES[name];
        const data = await readFile(new URL(`./ui/${file}`, import.meta.url));
        res.writeHead(200, { ...HEADERS, 'Content-Type': type });
        return res.end(data);
      }
      if (!Object.hasOwn(reads, name)) throw new HttpError(404, 'Not found');
      const query = Object.fromEntries(url.searchParams);
      const result = await reads[name](query);
      return json(res, 200, name === 'api/state' ? { ...result, wait } : result);
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (!Object.hasOwn(writes, name)) throw new HttpError(404, 'Not found');
    if (!origins.has(req.headers.origin)) throw new HttpError(403, 'Wrong origin');
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Expected application/json');
    return json(res, 200, await writes[name](await readBody(req)));
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (error instanceof Refused) return json(res, 409, { error: error.message, ...error.details });
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      return json(res, 500, { error: error instanceof GitError ? `git: ${error.message}` : error.message });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const actual = server.address().port;
  hosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`, ...(actual === 80 ? ['127.0.0.1', 'localhost'] : [])]);
  origins = new Set([...hosts].map((h) => `http://${h}`));
  return {
    server, port: actual,
    url: `http://127.0.0.1:${actual}/${secret}/`,
    openUrl: `http://127.0.0.1:${actual}/open/${once}`,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

function json(res, status, value) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...(status === 413 && { Connection: 'close' }) });
  return res.end(JSON.stringify(value));
}
