import { spawn } from 'node:child_process';
import path from 'node:path';

const MAX_OUTPUT = 256 * 1024 * 1024;

// Settings of the user's own git config that would change the output we parse.
const FIXED_CONFIG = [
  'core.quotepath=off', 'core.safecrlf=false', 'core.fsmonitor=false', 'color.ui=false',
  'diff.suppressBlankEmpty=false', 'diff.autoRefreshIndex=true',
].flatMap((c) => ['-c', c]);

export class GitError extends Error {}

/** Runs git and resolves with stdout as a Buffer. The user's index is never locked or refreshed. */
export function git(cwd, args, { input, env = {}, okCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', ...env };
    delete childEnv.GIT_EXTERNAL_DIFF;
    delete childEnv.GIT_DIFF_OPTS;
    const child = spawn('git', ['--literal-pathspecs', ...FIXED_CONFIG, ...args], { cwd, env: childEnv, windowsHide: true });
    const out = [];
    let size = 0;
    let err = '';
    let tooBig = false;
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) { tooBig = true; child.kill(); } else out.push(chunk);
    });
    child.stderr.setEncoding('utf8'); // a letter may be split between two chunks
    child.stderr.on('data', (chunk) => { if (err.length < 4000) err += chunk; });
    child.on('error', (e) => reject(new GitError(e.code === 'ENOENT' ? 'git was not found. Is it installed and on PATH?' : e.message)));
    child.on('close', (code) => {
      if (tooBig) reject(new GitError('The diff is larger than 256 MB. Is a build folder missing from .gitignore?'));
      else if (okCodes.includes(code)) resolve(Buffer.concat(out));
      else {
        const line = err.split('\n').find((l) => /^(fatal|error):/.test(l)) ?? err.split('\n')[0];
        reject(new GitError(line || `git ${args[0]} failed (${code})`));
      }
    });
    child.stdin.on('error', () => {}); // git may exit before reading everything
    child.stdin.end(input ?? '');
  });
}

const text = (buffer) => buffer.toString('utf8').replace(/\r?\n$/, '');

/** Finds the repository around `dir` and the folder inside .git where diffdesk keeps its data. */
export async function openRepo(dir) {
  const root = text(await git(dir, ['rev-parse', '--show-toplevel']));
  if (!root) throw new GitError('This repository has no working tree.');
  const inGit = async (name) => path.resolve(root, text(await git(root, ['rev-parse', '--git-path', name])));
  const [dataDir, indexFile] = await Promise.all([inGit('diffdesk'), inGit('index')]);
  return { root: path.resolve(root), dataDir, indexFile };
}

/** The commit to compare with: HEAD, or where the branch left `ref`. Null in a repository without commits. */
export async function resolveBase(repo, ref) {
  if (!ref) return text(await git(repo.root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { okCodes: [0, 1] })) || null;
  const commit = text(await git(repo.root, ['rev-parse', '-q', '--verify', '--end-of-options', `${ref}^{commit}`], { okCodes: [0, 1, 128] }));
  if (!commit) throw new GitError(`Unknown commit or branch: ${ref}`);
  const fork = text(await git(repo.root, ['merge-base', commit, 'HEAD'], { okCodes: [0, 1] }));
  if (!fork) throw new GitError(`${ref} and HEAD have no common commit.`);
  return fork;
}

export const emptyTree = async (repo) => text(await git(repo.root, ['hash-object', '-t', 'tree', '--stdin']));

export const readBlob = (repo, oid) => git(repo.root, ['cat-file', 'blob', oid]);

/** The blob as a checkout would write it: with line-ending conversion and filters applied. */
export const readCheckout = (repo, oid, file) => git(repo.root, ['cat-file', '--filters', `--path=${file}`, oid]);
