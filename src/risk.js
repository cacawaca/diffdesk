// What a reviewer should look at first. Each rule states a fact about the change, not a verdict.

const TEST_FILE = /(^|\/)(tests?|__tests__|specs?|e2e)\/|(^|\/)test_[^/]*\.py$|[._-](test|spec)s?\.[^/]+$|(Tests?|Spec)\.(cs|java|kt|swift|php|scala)$/;
const LOCK_FILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|packages\.lock\.json|flake\.lock)$/;
const CI_FILE = /^\.github\/(workflows|actions)\/|^\.gitlab-ci\.yml$|^\.circleci\/|(^|\/)(Jenkinsfile|azure-pipelines\.ya?ml|\.travis\.yml|bitbucket-pipelines\.yml)$|^\.husky\//;
const ACCESS_FILE = /(^|\/)(\.claude\/settings[^/]*\.json|\.mcp\.json|\.cursor\/mcp\.json|\.codex\/config\.toml|CODEOWNERS|\.npmrc|\.env(\.(?!example|sample|template)[^/]*)?)$/;

const SKIPPED = [
  /\b(describe|it|test|suite|context)\.(skip|todo|fixme)\b/, /\bx(it|describe|test)\s*\(/, /\b(describe|it|test)\.only\b/,
  /@(pytest\.mark\.(skip|skipif|xfail)|unittest\.skip|Disabled|Ignore)\b/, /\bpytest\.skip\(/, /\bt\.Skip(f|Now)?\(/,
  /#\[ignore/, /\[(Fact|Theory)\(.*\bSkip\s*=/, /\[Ignore\b/, /\bself\.skipTest\(/,
];
const ASSERTION = /\b(assert\w*|expect|should|Assert|verify)\b\s*[.(!]|\brequire\.\w|^\s*assert\s/;
const FAILURE_IGNORED = /\|\|\s*(true|:|exit 0)\s*($|["';&)])|continue-on-error:\s*true|allow_failure:\s*true/;
const CHECK_OFF = /eslint-disable|@ts-(ignore|nocheck|expect-error)|#\s*type:\s*ignore|#\s*noqa|biome-ignore|#pragma warning disable|@SuppressWarnings|\/\/\s*nolint|rubocop:disable|--no-verify|#\[allow\(/;

export const isTestFile = (file) => TEST_FILE.test(file);
export const isLockFile = (file) => LOCK_FILE.test(file);

const risk = (rule, weight, text) => ({ rule, weight, text });

export function fileRisks(file) {
  const found = [];
  const names = [file.path, file.oldPath].filter(Boolean);
  const any = (pattern) => names.some((n) => pattern.test(n));
  if (file.status === 'D') {
    found.push(any(TEST_FILE) ? risk('test-deleted', 100, 'Test file deleted') : risk('file-deleted', 50, 'File deleted'));
  }
  if (any(CI_FILE)) found.push(risk('ci', 80, 'Changes what CI or git hooks run'));
  if (any(ACCESS_FILE)) found.push(risk('access', 85, 'Settings for access, tools or secrets'));
  if (any(LOCK_FILE)) found.push(risk('lock-file', 20, 'Lock file'));
  if (file.modeChange?.[1] === '100755') found.push(risk('executable', 60, 'Made executable'));
  return found;
}

/** Puts each finding about the whole file on the hunk that shows it, or on the file if none does. */
function placeFindings(file) {
  for (const { names, ...found } of file.manifest) {
    const about = (hunk) => hunk.lines.some((l) => l.type !== ' ' && names.some((n) => l.text.includes(JSON.stringify(n))));
    (file.hunks.find(about) ?? file).risks.push(found);
  }
}

export function addRisks(file) {
  file.risks = fileRisks(file);
  for (const hunk of file.hunks) hunk.risks = hunkRisks(file, hunk);
  if (file.manifest) placeFindings(file);
}

export function hunkRisks(file, hunk) {
  const found = [];
  const added = hunk.lines.filter((l) => l.type === '+').map((l) => l.text);
  const removed = hunk.lines.filter((l) => l.type === '-').map((l) => l.text);
  // A line that was only moved or re-indented is not new.
  const known = new Set(removed.map((l) => l.trim()));
  const fresh = added.filter((l) => !known.has(l.trim()));

  if (isTestFile(file.path) && file.status !== 'D') {
    if (fresh.some((l) => /\.only\b/.test(l) && SKIPPED[2].test(l))) found.push(risk('test-only', 95, 'Runs only this test, all others are skipped'));
    else if (fresh.some((l) => SKIPPED.some((p) => p.test(l)))) found.push(risk('test-skipped', 95, 'Test skipped'));
    const count = (lines) => lines.filter((l) => ASSERTION.test(l)).length;
    const lost = count(removed) - count(added);
    if (lost > 0) found.push(risk('fewer-assertions', 90, `${lost} fewer assertion${lost > 1 ? 's' : ''}`));
  }
  if (fresh.some((l) => CHECK_OFF.test(l)) && !/\.(md|txt)$/.test(file.path)) found.push(risk('check-off', 70, 'Turns off a check'));

  if (file.manifest) return found; // compared as a whole, see manifest.js
  if ((CI_FILE.test(file.path) || /(^|\/)package\.json$/.test(file.path)) && fresh.some((l) => FAILURE_IGNORED.test(l))) {
    found.push(risk('failure-ignored', 96, 'A failing command is ignored here'));
  }
  if (!isLockFile(file.path)) {
    const names = newDependencies(file.path, hunk);
    if (names.length) found.push(risk('dependency', 75, `New dependency: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`));
    if (/(^|\/)package\.json$/.test(file.path) && fresh.some((l) => /"(pre|post)?install"|"prepare"/.test(l))) {
      found.push(risk('install-script', 85, 'Script that runs on install'));
    }
  }
  return found;
}

const VERSION = String.raw`(?:[\^~<>=v]*\s*\d[^"]*|\*|latest|next|(?:workspace|npm|file|link|git|git\+\w+|github|https?|catalog):[^"]*)`;
const MANIFESTS = [
  [/(^|\/)package\.json$/, new RegExp(String.raw`^\s*"((?:@[\w.-]+\/)?[\w.-]+)"\s*:\s*"${VERSION}"`)],
  [/(^|\/)requirements[^/]*\.(txt|in)$/, /^\s*([A-Za-z0-9][\w.-]*)\s*(?:\[[^\]]*\])?\s*(?:[=<>!~]=?|@|$)/],
  [/(^|\/)go\.mod$/, /^\s*(?:require\s+)?([\w.-]+\.[a-z]+\/\S+)\s+v\d/],
  [/(^|\/)Cargo\.toml$/, /^\s*([\w-]+)\s*=\s*(?:"[\^~=<>]*\d[^"]*"|\{.*\b(?:version|git|path)\b)/],
  [/\.(cs|fs|vb)proj$|(^|\/)Directory\.Packages\.props$/, /<Package(?:Reference|Version)\s+Include="([^"]+)"/],
  [/(^|\/)Gemfile$/, /^\s*gem\s+['"]([^'"]+)/],
];
const NOT_PACKAGES = new Set(['version', 'node', 'npm', 'pnpm', 'yarn', 'vscode', 'main', 'edition', 'rust-version', 'name']);

function newDependencies(file, hunk) {
  const pattern = MANIFESTS.find(([name]) => name.test(file))?.[1];
  if (!pattern) return [];
  const names = (type) => hunk.lines.filter((l) => l.type === type).map((l) => pattern.exec(l.text)?.[1]).filter((n) => n && !NOT_PACKAGES.has(n));
  const before = new Set(names('-')); // a changed version is not a new dependency
  return names('+').filter((n) => !before.has(n));
}
