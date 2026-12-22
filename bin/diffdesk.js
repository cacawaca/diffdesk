#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { GitError, openRepo, resolveBase } from '../src/git.js';
import { takeSnapshot, toJSON } from '../src/snapshot.js';
import { Store } from '../src/store.js';
import { createDesk, startServer } from '../src/server.js';

const USAGE = `diffdesk - review what a coding agent changed: keep, undo or comment on every change

Usage:
  diffdesk [options]            open the review page for the repository in this folder

Options:
  --base <ref>    also show commits made since the branch left <ref> (default: only
                  what is not committed yet)
  --wait          end when you press "Finish review", and print your comments to
                  stdout; made for agents that start diffdesk themselves
  --out <file>    where "Save to file" writes (default: .git/diffdesk/review.md)
  --port <n>      port to use (default: a free one)
  --no-open       print the address, do not start a browser
  --json          print the changes with their warnings as JSON and exit, no page
  --prompt        print the comments you have collected so far and exit
  -C <folder>     run as if started in <folder>
  --help, --version

Your files change only when you press Undo or Restore. Backups and comments are kept in
.git/diffdesk; backups older than 30 days are deleted. Stop the server with Ctrl+C.

Exit codes: 0 ok, 2 bad usage, not a git repository, or git failed.
`;

const log = (text) => process.stderr.write(`${text}\n`);

function parse() {
  return parseArgs({
    options: {
      base: { type: 'string' }, wait: { type: 'boolean' }, out: { type: 'string' }, port: { type: 'string', default: '0' },
      'no-open': { type: 'boolean' }, json: { type: 'boolean' }, prompt: { type: 'boolean' }, dir: { type: 'string', short: 'C', default: '.' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
  }).values;
}

function openBrowser(url) {
  const [command, args] = { win32: ['rundll32', ['url.dll,FileProtocolHandler', url]], darwin: ['open', [url]] }[process.platform] ?? ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => log('No browser could be started. Open the address yourself.'));
  child.unref();
}

async function main() {
  const values = parse();
  if (values.help) { process.stdout.write(USAGE); return; }
  if (values.version) {
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return;
  }
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65535) throw new GitError('--port must be a number from 0 to 65535.');

  if (!statSync(values.dir, { throwIfNoEntry: false })?.isDirectory()) throw new GitError(`No such folder: ${values.dir}`);
  const repo = await openRepo(values.dir).catch((error) => {
    throw /not a git repository/.test(error.message) ? new GitError('This folder is not in a git repository. diffdesk compares with the last commit, so it needs one.') : error;
  });
  const ref = values.base;
  await resolveBase(repo, ref);
  const store = new Store(repo.dataDir);
  const desk = createDesk({ repo, store, ref, out: values.out });

  if (values.json) {
    const snap = await takeSnapshot(repo, { ref });
    console.log(JSON.stringify({ base: snap.base, branch: snap.branch, notes: snap.notes, stagedOnly: snap.stagedOnly, files: snap.files.map((f) => toJSON(f, { full: true })) }, null, 2));
    return;
  }
  if (values.prompt) { process.stdout.write(await desk.prompt()); return; }

  await store.pruneOld();
  let running;
  const finish = async (text) => {
    process.stdout.write(text || 'The user finished the review and left no comments.\n');
    await running.close();
  };
  running = await startServer({ desk, port, wait: values.wait, onFinish: finish });
  log(`diffdesk  ${running.url}`);
  log(values.wait ? 'Waiting for "Finish review" on the page.' : 'Stop with Ctrl+C.');
  if (!values['no-open']) openBrowser(running.openUrl);
}

try {
  await main();
} catch (error) {
  if (error.code?.startsWith?.('ERR_PARSE_ARGS')) log(`${error.message}\n\n${USAGE}`);
  else if (error.code === 'EADDRINUSE') log('This port is in use. Choose another one, or leave out --port.');
  else log(error instanceof GitError ? error.message : `diffdesk failed: ${error.message}`);
  process.exitCode = 2;
}
