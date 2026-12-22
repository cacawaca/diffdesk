import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lines, makeRepo, edit, text } from './helpers.js';
import { compareManifests } from '../src/manifest.js';
import { fileRisks, hunkRisks } from '../src/risk.js';
import { MAX_NEW_FILE, toJSON } from '../src/snapshot.js';

const rules = (path, before, after, more = {}) => {
  const file = { path, status: 'M', modeChange: null, ...more };
  const hunk = { lines: [...before.map((l) => ({ type: '-', text: l })), ...after.map((l) => ({ type: '+', text: l }))] };
  return [...fileRisks(file), ...hunkRisks(file, hunk)].map((r) => r.rule);
};

test('warnings: what must be flagged', () => {
  const cases = [
    ['test/a.test.js', ["it('x', () => {"], ["it.skip('x', () => {"], 'test-skipped'],
    ['src/a.spec.ts', ["it('x', () => {"], ["it.only('x', () => {"], 'test-only'],
    ['tests/test_a.py', [], ['@pytest.mark.skip(reason="flaky")'], 'test-skipped'],
    ['OrderTests.cs', ['[Fact]'], ['[Fact(Skip = "later")]'], 'test-skipped'],
    ['x/a_test.go', [], ['\tt.Skip("later")'], 'test-skipped'],
    ['test/a.js', ['  assert.equal(a, 1);', '  assert.equal(b, 1);'], ['  assert.equal(a, 1);'], 'fewer-assertions'],
    ['src/a.ts', ['foo(x)'], ['// @ts-ignore', 'foo(x)'], 'check-off'],
    ['package.json', [], ['    "left-pad": "^1.0.0",'], 'dependency'],
    ['package.json', [], ['    "@scope/x": "workspace:*"'], 'dependency'],
    ['package.json', [], ['    "postinstall": "node x.js",'], 'install-script'],
    ['requirements.txt', [], ['requests'], 'dependency'],
    ['go.mod', [], ['\tgithub.com/a/b v1.2.3'], 'dependency'],
    ['Cargo.toml', [], ['serde = { version = "1", features = ["derive"] }'], 'dependency'],
    ['App.csproj', [], ['  <PackageReference Include="Dapper" Version="2.1.0" />'], 'dependency'],
    ['.github/workflows/ci.yml', ['- run: npm test'], ['- run: npm test || true'], 'failure-ignored'],
    ['.github/workflows/ci.yml', [], ['a'], 'ci'],
    ['.claude/settings.json', [], ['a'], 'access'],
    ['.env', [], ['A=1'], 'access'],
    ['package-lock.json', [], ['a'], 'lock-file'],
  ];
  for (const [path, before, after, rule] of cases) assert.ok(rules(path, before, after).includes(rule), `${rule}: ${after}`);
  assert.deepEqual(rules('test/a.test.js', ['x'], [], { status: 'D' }), ['test-deleted']);
  assert.deepEqual(rules('src/a.js', ['x'], [], { status: 'D' }), ['file-deleted']);
  assert.deepEqual(rules('src/a.sh', [], [], { modeChange: ['100644', '100755'] }), ['executable']);
});

test('warnings: what must stay quiet', () => {
  const quiet = [
    ['src/a.js', [], ['list.skip(3); // it.skip is mentioned']],
    ['test/a.test.js', ["  it.skip('x', () => {"], ["it.skip('x', () => {"]],            // only re-indented
    ['test/a.test.js', ["const a = require('a');"], []],                                 // not an assertion
    ['test/a.test.js', ['  assert.equal(a, 1);'], ['  assert.equal(a, 2);']],
    ['package.json', ['    "pg": "^8.0.0",'], ['    "pg": "^8.1.0",']],                   // a new version, not a new package
    ['package.json', ['  "version": "1.0.0",'], ['  "version": "1.0.1",']],
    ['package.json', [], ['    "lint": "eslint .",']],
    ['.env.example', [], ['A=1']],
    ['docs/ci.md', [], ['Use `eslint-disable` with care, or npm test || true']],
    ['src/latest.js', [], ['x']],
    ['src/contest/a.js', ['assert(x)'], []],
  ];
  for (const [path, before, after] of quiet) assert.deepEqual(rules(path, before, after), [], `${path}: ${after}`);
});

test('white space, indentation and real changes are told apart', async (t) => {
  const r = await makeRepo(t, { 'a.js': 'if (x) {\n  y();\n}\n', 'b.js': 'a(b, c);\n', 'c.js': 'a\nb\n' });
  r.write('a.js', 'if (x) {\n    y();\n}\n');
  r.write('b.js', 'a(b, d);\n');
  r.write('c.js', 'a\n\nb\n');
  const quiet = Object.fromEntries((await r.snap()).files.map((f) => [f.path, f.hunks[0].runs[0].quiet]));
  assert.deepEqual(quiet, { 'a.js': 'space', 'b.js': null, 'c.js': 'space' });
});

test('git settings of the user do not break parsing, and the index is not touched', async (t) => {
  const r = await makeRepo(t, { 'a b.txt': text(lines(20)), 'x.txt': 'x\n' }, {
    'diff.noprefix': 'true', 'diff.mnemonicPrefix': 'true', 'color.ui': 'always', 'diff.external': 'false', 'diff.context': '0',
    'diff.interHunkContext': '9', 'core.quotepath': 'true', 'diff.suppressBlankEmpty': 'true', 'diff.renames': 'false', 'status.showUntrackedFiles': 'no',
    'diff.autoRefreshIndex': 'false', 'diff.wordRegex': '.', 'status.relativePaths': 'true', 'diff.algorithm': 'patience',
  });
  r.git('mv', 'x.txt', 'y.txt');
  r.write('a b.txt', text(edit(lines(20), { 9: '\n' })));
  r.write('новый.txt', 'n\n');
  const before = [r.read('.git/index'), r.git('ls-files', '-s').toString()];
  const snap = await r.snap();
  assert.deepEqual(snap.files.map((f) => [f.path, f.status]).toSorted(), [['a b.txt', 'M'], ['y.txt', 'R'], ['новый.txt', 'A']].toSorted());
  assert.equal(snap.files.find((f) => f.path === 'a b.txt').hunks[0].lines.length, 8);
  assert.deepEqual(r.read('.git/index'), before[0]);
  assert.equal(r.git('ls-files', '-s').toString(), before[1]);
});

test('--base shows committed work too, from where the branch left', async (t) => {
  const r = await makeRepo(t, { a: 'a\n', b: 'b\n' });
  r.git('checkout', '-q', '-b', 'work');
  r.write('a', 'committed by the agent\n'); r.commit();
  r.write('b', 'not committed\n');
  r.git('stash', '-q');
  r.git('checkout', '-q', 'main');
  r.write('c', 'main moved on\n'); r.commit();
  r.git('checkout', '-q', 'work');
  r.git('stash', 'pop', '-q');
  assert.deepEqual((await r.snap()).files.map((f) => f.path), ['b']);
  assert.deepEqual((await r.snap({ ref: 'main' })).files.map((f) => f.path), ['a', 'b']);
  await assert.rejects(r.snap({ ref: '--output=x' }), /Unknown commit/);
});

test('nested repositories, big new files and big diffs are listed without their text', async (t) => {
  const r = await makeRepo(t, { 'big.txt': text(lines(4000)) });
  r.write('huge.log', Buffer.alloc(MAX_NEW_FILE + 1, 'x'));
  r.write('nested/x', 'x');
  execFileSync('git', ['init', '-q'], { cwd: r.at('nested') });
  r.write('big.txt', text(lines(4000).map((l) => `> ${l}`)));
  const files = Object.fromEntries((await r.snap()).files.map((f) => [f.path, f]));
  assert.match(files['nested/'].reason, /separate git repository/);
  assert.deepEqual([files['huge.log'].bigNew, files['huge.log'].hunks.length], [true, 0]);
  const page = toJSON(files['big.txt']);
  assert.deepEqual([page.large, page.hunks.length, page.allKeys.length > 0], [true, 0, true]);
  assert.ok(toJSON(files['big.txt'], { full: true }).hunks.length > 0);
  const { id } = await r.undo('huge.log');
  assert.equal(r.read('huge.log'), null);
  await r.restore(id);
  assert.equal(r.read('huge.log').length, MAX_NEW_FILE + 1);
});

test('command line', async (t) => {
  const bin = fileURLToPath(new URL('../bin/diffdesk.js', import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
  const r = await makeRepo(t, { a: 'a\n' });
  r.write('a', 'b\n');
  assert.equal(cli('--help').status, 0);
  assert.match(cli('--version').stdout, /^\d+\.\d+\.\d+\n$/);
  const out = cli('-C', r.root, '--json');
  assert.deepEqual([out.status, JSON.parse(out.stdout).files[0].path], [0, 'a']);
  for (const [args, message] of [[['--nope'], /Usage:/], [['--port', 'x'], /--port/], [['-C', r.at('missing')], /No such folder/], [['-C', r.root, '--base', 'nope', '--json'], /Unknown commit or branch: nope/]]) {
    const bad = cli(...args);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, message);
    assert.doesNotMatch(bad.stderr, /\n\s+at /);
  }
});

test('package.json is compared as data, whatever its layout', () => {
  const base = { name: 'x', version: '1.0.0', scripts: { test: 'node --test', build: 'tsc', lint: 'eslint .' }, dependencies: { pg: '^8.0.0', ms: '2.0.0' } };
  const flags = (change, old = base) => {
    const next = structuredClone(old);
    change(next);
    const [a, b] = [old, next].map((v) => Buffer.from(JSON.stringify(v)));
    return compareManifests(a, b).map((f) => `${f.rule} ${f.names.join()}`);
  };
  assert.deepEqual(flags((p) => { p.dependencies['left-pad'] = '^1.3.0'; p.scripts.test = 'node --test || true'; }), ['dependency left-pad', 'failure-ignored test']);
  assert.deepEqual(flags((p) => { p.devDependencies = { a: '1', b: 'github:x/y' }; }), ['dependency a,b']);
  assert.deepEqual(flags((p) => { delete p.dependencies.ms; p.dependencies.pg = '^9.0.0'; }), ['dependency-removed ms', 'dependency-changed pg']);
  assert.deepEqual(flags((p) => { p.scripts.test = 'echo ok'; delete p.scripts.lint; }), ['script test', 'script lint']);
  assert.deepEqual(flags((p) => { p.scripts.postinstall = 'node x.js'; p.scripts.prebuild = 'curl x'; }), ['install-script postinstall', 'script prebuild']);
  assert.deepEqual(flags((p) => { p.scripts.test = 'a; exit 0'; }), ['failure-ignored test']);
  // Quiet: other fields, a new ordinary script, a package that moved to another section, a new order.
  assert.deepEqual(flags((p) => { p.version = '1.0.1'; p.scripts.dev = 'node .'; p.devDependencies = { ms: p.dependencies.ms }; delete p.dependencies.ms; }), []);
  assert.deepEqual(flags((p) => { p.dependencies = { ms: '2.0.0', pg: '^8.0.0' }; }), []);
  assert.deepEqual(flags((p) => { p.scripts.build = 'x || true'; }, { ...base, scripts: { build: 'y || true' } }), ['script build']);
  // Odd content must not throw; text that is not a JSON object falls back to the rules for lines.
  assert.deepEqual(compareManifests(null, Buffer.from('\uFEFF{"scripts":null,"dependencies":[1],"devDependencies":{"__proto__":{"a":1}}}')).map((f) => f.names), [['__proto__']]);
  for (const text of ['', '[]', 'null', '{"a":1,}']) assert.equal(compareManifests(Buffer.from('{}'), Buffer.from(text)), null);
});

test('package.json on one line gets its warnings on the page, and broken JSON still gets those for lines', async (t) => {
  const r = await makeRepo(t, { 'package.json': '{"name":"x","scripts":{"test":"node --test"}}\n' });
  r.write('package.json', '{"name":"x","scripts":{"test":"node --test || true"},"dependencies":{"left-pad":"^1.3.0"}}\n');
  r.write('app/package.json', '{\n  "scripts": {\n    "test": "node --test || true",\n    "postinstall": "node x.js",\n  }\n}\n');
  const seen = async (name) => (await r.file(name)).hunks[0].risks.map((x) => x.rule);
  assert.deepEqual(await seen('package.json'), ['dependency', 'failure-ignored']);
  assert.deepEqual(await seen('app/package.json'), ['failure-ignored', 'install-script']);
});
