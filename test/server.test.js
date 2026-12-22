import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createDesk, startServer } from '../src/server.js';
import { makeRepo } from './helpers.js';

async function start(t, options = {}) {
  const r = await makeRepo(t, { 'a.txt': 'old\n', 'b.txt': 'b\n' });
  r.write('a.txt', 'new\n');
  const desk = createDesk({ repo: r.repo, store: r.store });
  const running = await startServer({ desk, ...options });
  t.after(() => running.close());
  const base = new URL(running.url);
  /** A raw request, because fetch does not let a caller forge Host or Origin. */
  const send = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: running.port, path, method, headers: { Host: base.host, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const good = { Origin: base.origin, 'Content-Type': 'application/json' };
  const post = (name, body, headers = good) => send(`${base.pathname}api/${name}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const state = async () => (await send(`${base.pathname}api/state`)).json();
  return { r, running, base, send, post, good, state };
}

test('hostile requests are refused and change nothing', async (t) => {
  const { r, base, send, post, good, state, running } = await start(t);
  const file = (await state()).files[0];
  const undoA = { path: 'a.txt', rev: file.rev, keys: null };
  const refused = async (promise, status, why) => assert.equal((await promise).status, status, why);

  await refused(send('/'), 404, 'no secret');
  await refused(send('/api/state'), 404, 'no secret, api');
  await refused(send(`/${'x'.repeat(32)}/api/state`), 404, 'wrong secret');
  await refused(send(`${base.pathname}api/state`, { headers: { Host: `evil.example:${running.port}` } }), 421, 'DNS rebinding');
  await refused(send(`${base.pathname}api/state`, { headers: { Host: `127.0.0.1:${running.port + 1}` } }), 421, 'other port');
  await refused(send(`${base.pathname}api/state`, { headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403, 'cross-site read');
  await refused(send(`${base.pathname}api/state`, { headers: { 'Sec-Fetch-Site': 'same-site' } }), 403, 'another local port');

  await refused(post('undo', undoA, { ...good, Origin: 'https://evil.example' }), 403, 'other origin');
  await refused(post('undo', undoA, { ...good, Origin: 'null' }), 403, 'sandboxed frame');
  await refused(post('undo', undoA, { 'Content-Type': 'application/json' }), 403, 'no origin');
  await refused(post('undo', undoA, { ...good, 'Content-Type': 'text/plain' }), 415, 'form-like request');
  await refused(send(`${base.pathname}api/undo`), 404, 'write through GET');
  await refused(send(`${base.pathname}api/undo`, { method: 'PUT', headers: good }), 405);
  await refused(post('undo', '{'), 400, 'broken JSON');
  await refused(post('undo', '[]'), 400);
  await refused(post('undo', { path: 'a.txt', rev: file.rev, keys: [] }), 400);
  await refused(post('undo', { path: 'a.txt', rev: file.rev, keys: ['nope'] }), 409);
  await refused(post('undo', { path: 'a.txt', rev: file.rev }), 400, 'missing keys must not mean "whole file"');
  await refused(post('finish', {}), 404, 'only with --wait');
  await refused(post('constructor', {}), 404);
  await refused(send(`${base.pathname}__proto__`), 404);
  for (const path of ['../b.txt', '..\\b.txt', '.git/config', '/etc/passwd', 'C:\\Windows\\win.ini', 'b.txt']) {
    await refused(post('undo', { path, rev: file.rev, keys: null }), 409, path);
  }
  for (const id of ['../../..', '..', 'x']) await refused(post('restore', { id }), 409, id);
  for (const path of ['../server.js', '..%2fserver.js', '%2e%2e/server.js', 'index.html/', 'app.js/x']) await refused(send(base.pathname + path), 404, path);
  await refused(post('comment', { path: 'a.txt', body: 'x'.repeat(5 * 1024 * 1024), quote: [] }).catch(() => ({ status: 413 })), 413);

  assert.equal(r.read('a.txt').toString(), 'new\n');
  assert.equal(r.read('b.txt').toString(), 'b\n');
  assert.deepEqual(await r.store.backups(), []);
});

test('every answer has a strict policy and is not cached or readable by other sites', async (t) => {
  const { base, send } = await start(t);
  for (const path of [base.pathname, `${base.pathname}app.js`, `${base.pathname}api/state`, '/nope']) {
    const { headers } = await send(path);
    assert.match(headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'.*require-trusted-types-for 'script'/);
    assert.doesNotMatch(headers['content-security-policy'], /unsafe|\*/);
    assert.equal(headers['cache-control'], 'no-store');
    assert.equal(headers['referrer-policy'], 'no-referrer');
    assert.equal(headers['access-control-allow-origin'], undefined);
  }
});

test('listens on 127.0.0.1 only', async (t) => {
  const { running } = await start(t);
  assert.equal(running.server.address().address, '127.0.0.1');
});

test('the address given to the browser works once', async (t) => {
  const { running, base, send } = await start(t);
  const path = new URL(running.openUrl).pathname;
  const first = await send(path);
  assert.deepEqual([first.status, first.headers.location], [302, base.pathname]);
  assert.equal((await send(path)).status, 404);
  assert.equal((await send('/open/')).status, 404);
});

test('a malformed request does not stop the server', async (t) => {
  const { running, state } = await start(t);
  await new Promise((resolve) => {
    const socket = net.connect(running.port, '127.0.0.1', () => socket.end('GET //\\ HTTP/1.1\r\nHost: \r\n\r\n'));
    socket.on('close', resolve).on('error', resolve).resume();
  });
  assert.equal((await state()).files.length, 1);
});

test('undo, warning when the change comes back, restore, comments and prompt over HTTP', async (t) => {
  const { r, post, state, base, send } = await start(t);
  let s = await state();
  const again = (await send(`${base.pathname}api/state?v=${s.version}`)).json();
  assert.deepEqual([again.same, again.files], [true, undefined]);
  const [file] = s.files;
  await post('comment', { path: 'a.txt', body: 'why?', quote: file.hunks[0].lines.slice(1).map((l) => l.slice(0, 2)), start: 1, end: 1 });
  const { id } = (await post('undo', { path: 'a.txt', rev: file.rev, keys: [file.hunks[0].runs[0].key] })).json();
  assert.equal(r.read('a.txt').toString(), 'old\n');
  s = await state();
  assert.deepEqual([s.files.length, s.unsent, s.comments.length, s.history[0].id], [0, 1, 1, id]);
  const { text } = (await send(`${base.pathname}api/prompt`)).json();
  assert.match(text, /why\?/);
  assert.match(text, /Do not bring it back/);

  r.write('a.txt', 'new\n'); // the agent does it again
  assert.equal((await state()).files[0].risks[0].rule, 'came-back');
  r.write('a.txt', 'old\n');

  await post('clear', {});
  assert.equal((await send(`${base.pathname}api/prompt`)).json().text, '');
  await post('put-back', {});
  assert.equal((await state()).comments.length, 1);
  assert.equal((await post('restore', { id })).status, 200);
  assert.equal(r.read('a.txt').toString(), 'new\n');
});

test('a kept change stays kept when another change in the file is undone, and not when it is edited', async (t) => {
  const { r, post, state } = await start(t);
  const body = (a, z) => `${a}\n${'same\n'.repeat(12)}${z}\n`;
  r.write('b.txt', body('a', 'z'));
  r.commit();
  r.write('b.txt', body('a1\na2', 'z2'));
  let [file] = (await state()).files;
  const [top, bottom] = file.hunks.map((h) => h.runs[0].key);
  await post('keep', { keys: [bottom], kept: true });
  await post('undo', { path: 'b.txt', rev: file.rev, keys: [top] });
  let s = await state();
  [file] = s.files;
  assert.deepEqual([file.hunks.length, s.kept.includes(file.hunks[0].runs[0].key)], [1, true]);
  r.write('b.txt', body('a', 'z3'));
  s = await state();
  assert.equal(s.kept.includes(s.files[0].hunks[0].runs[0].key), false);
});

test('--wait: finish hands the text over', async (t) => {
  let finished;
  const done = new Promise((resolve) => { finished = resolve; });
  const { post, state } = await start(t, { wait: true, onFinish: finished });
  assert.equal((await state()).wait, true);
  await post('comment', { path: 'a.txt', body: 'please rename', quote: [] });
  assert.equal((await post('finish', {})).status, 200);
  assert.match(await done, /a\.txt\nplease rename/);
});
